// Lógica compartida de calificaciones de viandas (traída de Valmax / Beti Jai y adaptada
// al formato de pedidos de esta app: "MENU C/POSTRE Y BEBIDA").
//
// Dónde se guarda cada cosa (las calificaciones NO son anónimas):
// - Firestore del cliente, colección "calificaciones", id `${uid}_${semana}_${dia}[_postre]`:
//   la calificación con el empleado (uid, nombre, apellido, legajo). El id fijo evita
//   calificar dos veces.
// - Catálogo central (beti-jai-catalogo), colección "calificaciones": una copia con el
//   empleado y el cliente, para el panel central del dueño de Beti Jai. Las reglas del
//   catálogo dejan a los clientes solo agregar; leer, solo a la cuenta del dueño.
// - Catálogo central, doc "config/etiquetasCalificacion" (opcional):
//   permite cambiar los comentarios rápidos para todos los clientes a la vez.

import { signInAnonymously } from 'firebase/auth';
import { doc, getDoc } from 'firebase/firestore';
import { catalogAuth, catalogDb } from './firebase';

export const DIAS = ['lunes', 'martes', 'miercoles', 'jueves', 'viernes'];
export const DIAS_LABEL = {
  lunes: 'Lunes', martes: 'Martes', miercoles: 'Miércoles', jueves: 'Jueves', viernes: 'Viernes'
};

// Hora (Argentina) a partir de la cual se puede calificar la vianda del día
export const HORA_HABILITA_CALIFICACION = 14;

export const ETIQUETAS_DEFAULT = {
  positivas: [
    'Muy rico',
    'Buena porción',
    'Buena presentación',
    'Bien condimentado',
  ],
  negativas: [
    'Porción chica',
    'Muy salado',
    'Le faltó sabor',
    'Muy grasoso',
    'Pasado de cocción',
    'Poco cocido',
    'No coincidía con el menú',
    'Faltó algo en la entrega',
    'Envase en mal estado',
  ],
};

// El postre se califica aparte, con sus propios comentarios rápidos
export const ETIQUETAS_POSTRE_DEFAULT = {
  positivas: [
    'Muy rico',
    'Buena porción',
    'Buena presentación',
  ],
  negativas: [
    'Porción chica',
    'Muy dulce',
    'Le faltó sabor',
    'No estaba fresco',
    'No coincidía con el menú',
    'Faltó en la entrega',
    'Envase en mal estado',
  ],
};

export const MAX_COMENTARIO = 500;

// Fecha/hora actual en Argentina
export const ahoraArgentina = () =>
  new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Argentina/Buenos_Aires' }));

export const getLunes = (fecha) => {
  const d = new Date(fecha);
  const day = d.getDay();
  d.setDate(d.getDate() - day + (day === 0 ? -6 : 1));
  d.setHours(0, 0, 0, 0);
  return d;
};

// ¿De qué semana es el "menú actual"? Se deduce de la fecha del último cierre semanal:
// un cierre de viernes a domingo deja cargada la semana SIGUIENTE; uno de lunes a jueves,
// la semana en curso. Sin dato de cierre, se asume la semana en curso.
export const lunesDelMenuActual = (ultimoCierre, ahora) => {
  if (!ultimoCierre) return getLunes(ahora);
  const lunes = getLunes(ultimoCierre);
  if ([5, 6, 0].includes(ultimoCierre.getDay())) lunes.setDate(lunes.getDate() + 7);
  return lunes;
};

export const fechaISO = (d) => {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const normalizar = (t) =>
  (t ?? '').toString().toLowerCase()
    .normalize('NFD').replace(/\p{Diacritic}/gu, '')
    .replace(/[^a-z0-9]/g, '');

// Partes de un pedido. En "pedidos" queda como "BETI JAI C/FLAN Y COCA"; en el historial,
// el cierre semanal le agrega el plato: "BETI JAI / MILANESA C/FLAN Y COCA".
// Devuelve { menu: 'BETI JAI', vianda: 'MILANESA' (solo en el historial), postre: 'FLAN', bebida: 'COCA' }.
export const separarPedido = (valor) => {
  const s = (valor || '').replace(/_/g, ' ').toUpperCase().trim();
  const vacio = { menu: '', vianda: '', postre: '', bebida: '' };
  if (!s || normalizar(s).startsWith('nopedir')) return vacio;
  const y = s.lastIndexOf(' Y ');
  const bebida = y === -1 ? '' : s.slice(y + 3).trim();
  const menuPostre = y === -1 ? s : s.slice(0, y);
  const c = menuPostre.lastIndexOf(' C/');
  const postre = c === -1 ? '' : menuPostre.slice(c + 3).trim();
  const [menu, ...resto] = (c === -1 ? menuPostre : menuPostre.slice(0, c)).split(' / ');
  return { menu: menu.trim(), vianda: resto.join(' / ').trim(), postre, bebida };
};

// "BETI JAI C/FLAN Y COCA" (ya viene en mayúsculas; los viejos podían tener "_")
export const labelOpcion = (valor) => (valor || '').replace(/_/g, ' ').toUpperCase().trim();

// "BETI JAI C/FLAN Y COCA" -> "BETI JAI"
export const categoriaDeOpcion = (valor) => separarPedido(valor).menu;

export const esPedidoValido = (valor) => {
  const n = normalizar(valor);
  return n !== '' && !n.startsWith('nopedir');
};

// Postre del día que trae el menú ("FLAN / GELATINA / YOGURT" -> "FLAN"),
// con el mismo criterio que el formulario de pedidos.
export const postreDelDiaDelMenu = (menuDia) => {
  if (typeof menuDia?.postre !== 'string') return '';
  return menuDia.postre.split('/').map(p => p.trim())
    .find(p => p && !/GELATINA|YOGURT/i.test(p)) || '';
};

// Claves del menú en que puede estar cada opción (mismo criterio que el cierre semanal)
const CLAVES_MENU = [
  { nombres: ['beti jai'], claves: ['opcion1', 'betijai'] },
  { nombres: ['menu pbt', 'pbt', 'opcion pebete', 'pebete'], claves: ['opcionpebetex2', 'menupbtx2', 'pebete'] },
  { nombres: ['pastas', 'pasta'], claves: ['pastas', 'pasta'] },
  { nombres: ['light'], claves: ['light'] },
  { nombres: ['clasico'], claves: ['clasico'] },
  { nombres: ['ensalada'], claves: ['ensaladas', 'ensalada'] },
  { nombres: ['dieta blanda'], claves: ['dietaBlanda', 'dieta_blanda', 'dietablanda'] },
  { nombres: ['sand de miga', 'sandwich', 'sand miga'], claves: ['sandwichMiga', 'sandwichdemiga'] },
];

const textoDeCampo = (valor) => {
  if (typeof valor === 'string') return valor;
  if (valor && typeof valor === 'object') return valor.tipo || valor.ensalada1 || '';
  return '';
};

// Plato del menú que corresponde a la opción pedida ("BETI JAI" -> "Milanesa con puré")
const platoDelMenu = (menu, menuDia) => {
  if (!menu || !menuDia || typeof menuDia !== 'object') return '';
  const menuNorm = normalizar(menu);
  for (const { nombres, claves } of CLAVES_MENU) {
    if (!nombres.some(n => menuNorm.includes(normalizar(n)))) continue;
    for (const k of claves) {
      const texto = textoDeCampo(menuDia[k]);
      if (texto) return texto;
    }
  }
  // Si no: la clave del menú es el nombre de la opción sin espacios ("pastas", "milanesas"...)
  const candidata = Object.entries(menuDia)
    .filter(([k]) => !['esFeriado', 'postre', 'opciones'].includes(k))
    .map(([k, v]) => [normalizar(k), textoDeCampo(v)])
    .filter(([k, texto]) => k && texto && (menuNorm.startsWith(k) || k.startsWith(menuNorm)))
    .sort(([a], [b]) => b.length - a.length)[0];
  return candidata ? candidata[1] : '';
};

const capitalizar = (t) => (t ? t.charAt(0) + t.slice(1).toLowerCase() : '');

// Dado el pedido de un día y el menú de ese día, devuelve el texto del plato y del postre,
// y si el postre es el postre del día del menú (y no uno fijo: gelatina, yogur...).
export const resolverPlato = (valorPedido, menuDia) => {
  const { menu, vianda, postre } = separarPedido(valorPedido);
  const plato = (platoDelMenu(menu, menuDia) || capitalizar(vianda)).trim();

  const delDia = postreDelDiaDelMenu(menuDia);
  // "C/POSTRE" (menús viejos) o el nombre real del postre del día ("C/FLAN")
  const esDelDia = postre === 'POSTRE' || (!!delDia && normalizar(postre) === normalizar(delDia));
  let textoPostre = '';
  if (esDelDia) textoPostre = delDia || 'Postre del día';
  else if (postre) textoPostre = capitalizar(postre);
  return { plato, postre: textoPostre.trim(), postreDelDia: esDelDia };
};

// ¿La opción pedida incluye postre? En esta app el postre se elige siempre, pero un pedido
// cargado a mano podría no tenerlo. Todos los postres se califican (también gelatina y yogur).
export const tienePostre = (valorPedido) => separarPedido(valorPedido).postre !== '';

// Valor del pedido de un día: puede venir como { pedido, esTardio } o como string
// (los registros editados desde HistorialPedidos quedan como string).
export const valorPedidoDia = (dia) => (dia && typeof dia === 'object' ? dia.pedido : dia) || '';

// Copias de menús que SubirMenu guarda en "menus" con id aleatorio, agrupadas por el texto
// de "semana" y ordenadas por fecha de subida. Sirven para registros viejos del historial
// que no tienen menuDias. OJO: el texto de semana puede repetirse en cada ciclo, por eso se
// guarda la lista completa y se elige según la fecha del registro (ver menuDeCopias).
const DOCS_FIJOS_MENU = ['menuActual', 'menuProxima', 'menuAnterior'];
export const indexarCopiasMenu = (docs) => {
  const porSemana = {};
  docs
    .filter(d => !DOCS_FIJOS_MENU.includes(d.id))
    .map(d => d.data())
    .filter(m => m.semana && m.dias)
    .forEach(m => {
      (porSemana[m.semana] = porSemana[m.semana] || []).push({
        dias: m.dias,
        subido: m.ultimaModificacion?.toDate ? m.ultimaModificacion.toDate() : null,
      });
    });
  Object.values(porSemana).forEach(lista => lista.sort((a, b) => (a.subido || 0) - (b.subido || 0)));
  return porSemana;
};

// Menú (dias) de un registro viejo: la copia con su mismo texto de semana subida más
// recientemente ANTES del cierre de ese registro (una posterior sería de otro ciclo).
export const menuDeCopias = (copias, semanaTexto, fechaCierre) => {
  const lista = copias?.[semanaTexto];
  if (!lista?.length) return null;
  if (!fechaCierre) return lista[lista.length - 1].dias;
  const previas = lista.filter(c => c.subido && c.subido <= fechaCierre);
  return previas.length ? previas[previas.length - 1].dias : null;
};

// Abre una sesión anónima en el catálogo (si está habilitada) para que las reglas
// puedan exigir request.auth != null. Si no está habilitada, sigue sin sesión.
export const asegurarSesionCatalogo = async () => {
  if (catalogAuth.currentUser) return;
  try {
    await signInAnonymously(catalogAuth);
  } catch (e) {
    console.warn('No se pudo iniciar sesión anónima en el catálogo:', e.code || e.message);
  }
};

// Devuelve { comida: {positivas, negativas}, postre: {positivas, negativas} }.
// En el catálogo, config/etiquetasCalificacion puede tener positivas/negativas (comida)
// y postrePositivas/postreNegativas.
export const cargarEtiquetas = async () => {
  const lista = (valor, defecto) => (Array.isArray(valor) ? valor : defecto);
  try {
    const snap = await getDoc(doc(catalogDb, 'config', 'etiquetasCalificacion'));
    if (snap.exists()) {
      const data = snap.data();
      return {
        comida: {
          positivas: lista(data.positivas, ETIQUETAS_DEFAULT.positivas),
          negativas: lista(data.negativas, ETIQUETAS_DEFAULT.negativas),
        },
        postre: {
          positivas: lista(data.postrePositivas, ETIQUETAS_POSTRE_DEFAULT.positivas),
          negativas: lista(data.postreNegativas, ETIQUETAS_POSTRE_DEFAULT.negativas),
        },
      };
    }
  } catch (e) {
    console.warn('No se pudieron cargar las etiquetas del catálogo:', e.message);
  }
  return { comida: ETIQUETAS_DEFAULT, postre: ETIQUETAS_POSTRE_DEFAULT };
};
