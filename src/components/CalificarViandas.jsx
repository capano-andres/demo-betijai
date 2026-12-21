import React, { useEffect, useState } from 'react';
import { getAuth } from 'firebase/auth';
import { addDoc, collection, doc, getDoc, getDocs, query, serverTimestamp, setDoc, where } from 'firebase/firestore';
import { db, catalogDb, CLIENTE_ID, CLIENTE_NOMBRE } from '../firebase';
import {
  DIAS, DIAS_LABEL, HORA_HABILITA_CALIFICACION, MAX_COMENTARIO,
  ahoraArgentina, getLunes, lunesDelMenuActual, fechaISO, esPedidoValido, labelOpcion, categoriaDeOpcion,
  resolverPlato, asegurarSesionCatalogo, cargarEtiquetas,
  valorPedidoDia, indexarCopiasMenu, menuDeCopias, tienePostre,
} from '../calificaciones';
import './CalificarViandas.css';

// Id de la calificación de un empleado para un día (en "calificaciones" de la base del cliente).
// Un id fijo por día evita que se califique dos veces. El postre tiene el suyo (se califica aparte).
const idMarca = (uid, semana, dia, tipo = 'comida') =>
  `${uid}_${semana}_${dia}${tipo === 'postre' ? '_postre' : ''}`;

// Días (getDay) en los que todavía se puede calificar la semana anterior: lunes a miércoles
const DIAS_CALIFICA_SEMANA_ANTERIOR = [1, 2, 3];

// Un día pedido = una tarjeta para la comida y otra para el postre que eligió
// (el postre del día, la gelatina, el yogur...). La bebida no se califica.
const separarComidaYPostre = (base) => {
  const comida = { ...base, tipo: 'comida', key: `${base.semana}_${base.dia}` };
  return base.conPostre ? [comida, { ...base, tipo: 'postre', key: `${base.semana}_${base.dia}_postre` }] : [comida];
};

// Fila de 1 a 5 estrellas
const Estrellas = ({ valor, onChange, label }) => (
  <div className="calificar-estrellas" role="radiogroup" aria-label={label}>
    {[1, 2, 3, 4, 5].map(n => (
      <button
        key={n}
        type="button"
        role="radio"
        aria-checked={valor === n}
        aria-label={`${n} estrella${n > 1 ? 's' : ''}`}
        className={`estrella${n <= valor ? ' activa' : ''}`}
        onClick={() => onChange(n)}
      >
        ★
      </button>
    ))}
  </div>
);

// Comentarios rápidos; con 3 estrellas o menos se muestran primero los negativos
const Etiquetas = ({ opciones, estrellas, seleccionadas, onToggle }) => (
  <div className="calificar-etiquetas">
    {(estrellas && estrellas <= 3
      ? [...opciones.negativas, ...opciones.positivas]
      : [...opciones.positivas, ...opciones.negativas]
    ).map(et => (
      <button
        key={et}
        type="button"
        className={`etiqueta${seleccionadas.includes(et) ? ' activa' : ''}${opciones.negativas.includes(et) ? ' negativa' : ''}`}
        onClick={() => onToggle(et)}
      >
        {et}
      </button>
    ))}
  </div>
);

const sumarDias = (fecha, n) => {
  const d = new Date(fecha);
  d.setDate(d.getDate() + n);
  return d;
};

// Respaldo para registros del historial sin menuDias (cierres hechos antes de este cambio):
// la copia del menú que SubirMenu guarda en "menus" con el mismo texto de "semana".
const buscarCopiaMenu = async (semanaTexto, fechaCierre) => {
  if (!semanaTexto) return null;
  try {
    const snap = await getDocs(query(collection(db, 'menus'), where('semana', '==', semanaTexto)));
    const dias = menuDeCopias(indexarCopiasMenu(snap.docs), semanaTexto, fechaCierre);
    return dias ? { dias } : null;
  } catch (e) {
    console.warn('No se pudo buscar la copia del menú anterior:', e.message);
    return null;
  }
};

// Arma un día calificable a partir del pedido y el menú de esa semana
const armarCandidato = (lunesSemana, dia, pedido, menu) => {
  const fecha = sumarDias(lunesSemana, DIAS.indexOf(dia));
  const habilita = new Date(fecha);
  habilita.setHours(HORA_HABILITA_CALIFICACION, 0, 0, 0);
  return {
    dia,
    semana: fechaISO(lunesSemana),
    fecha,
    habilita,
    valor: pedido?.[dia]?.pedido,
    menuDia: menu?.dias?.[dia],
  };
};

// Muestra al empleado las viandas de esta semana que ya comió y todavía no calificó.
const CalificarViandas = () => {
  const [pendientes, setPendientes] = useState([]);
  const [etiquetas, setEtiquetas] = useState(null);
  const [abierto, setAbierto] = useState(null); // key del día que se está calificando
  const [estrellas, setEstrellas] = useState(0);
  const [seleccionadas, setSeleccionadas] = useState([]);
  const [comentario, setComentario] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState('');
  const [gracias, setGracias] = useState(false);

  useEffect(() => {
    cargarPendientes();
    cargarEtiquetas().then(setEtiquetas);
  }, []);

  const cargarPendientes = async () => {
    try {
      const user = getAuth().currentUser;
      if (!user) return;

      const ahora = ahoraArgentina();
      const lunesHoy = getLunes(ahora);
      const lunesAnterior = sumarDias(lunesHoy, -7);
      const viernesAnterior = sumarDias(lunesHoy, -3);
      // De lunes a miércoles todavía se puede calificar lo que quedó de la semana anterior
      const habilitaSemanaAnterior = DIAS_CALIFICA_SEMANA_ANTERIOR.includes(ahora.getDay());

      // ¿De qué semana es el "menú actual"? Depende de cuándo se hizo el último cierre.
      const rotSnap = await getDoc(doc(db, 'config', 'ultimaRotacion'));
      const rot = rotSnap.exists() ? rotSnap.data().fecha?.toDate?.() : null;
      const lunesMenu = lunesDelMenuActual(rot, ahora);
      const menuEsDeEstaSemana = lunesMenu.getTime() === lunesHoy.getTime();
      const menuEsDeLaSemanaPasada = lunesMenu.getTime() === lunesAnterior.getTime();

      const candidatos = [];

      // A) Menú actual. Normalmente es el de esta semana: se ofrecen sus días.
      //    Si el cierre todavía no se hizo, el menú actual sigue siendo el de la semana pasada:
      //    sus días se ofrecen solo de lunes a miércoles.
      //    (Si el cierre ya se hizo de viernes a domingo, el menú actual es de la semana que
      //    viene: todavía no se comió, no hay nada que calificar.)
      if (menuEsDeEstaSemana || (menuEsDeLaSemanaPasada && habilitaSemanaAnterior)) {
        const [menuSnap, pedidosSnap] = await Promise.all([
          getDoc(doc(db, 'menus', 'menuActual')),
          getDocs(query(collection(db, 'pedidos'), where('tipo', '==', 'actual'), where('uidUsuario', '==', user.uid))),
        ]);
        if (menuSnap.exists() && !pedidosSnap.empty) {
          const pedido = pedidosSnap.docs
            .map(d => d.data())
            .sort((a, b) => (b.fechaCreacion?.seconds || 0) - (a.fechaCreacion?.seconds || 0))[0];
          DIAS.forEach(dia => candidatos.push(armarCandidato(lunesMenu, dia, pedido, menuSnap.data())));
        }
      }

      // B) De lunes a miércoles, si el cierre ya se hizo: los días de la semana pasada.
      //    El pedido sale del historial, que desde ahora trae el menú de su semana (menuDias).
      if (habilitaSemanaAnterior && menuEsDeEstaSemana) {
        try {
          const histSnap = await getDocs(
            query(collection(db, 'historial_pedidos'), where('uidUsuario', '==', user.uid))
          );
          const pedidoAnterior = histSnap.docs
            .map(d => d.data())
            .filter(h => h.corteSemana && h.fechaPedido?.toDate && h.fechaPedido.toDate() >= viernesAnterior)
            .sort((a, b) => b.fechaPedido.seconds - a.fechaPedido.seconds)[0];
          if (pedidoAnterior) {
            const menuSemanaPasada = pedidoAnterior.menuDias
              ? { dias: pedidoAnterior.menuDias }
              : await buscarCopiaMenu(pedidoAnterior.semana, pedidoAnterior.fechaPedido.toDate());
            const pedidoSemanaPasada = Object.fromEntries(
              DIAS.map(dia => [dia, { pedido: valorPedidoDia(pedidoAnterior[dia]) }])
            );
            DIAS.forEach(dia => candidatos.push(armarCandidato(lunesAnterior, dia, pedidoSemanaPasada, menuSemanaPasada)));
          }
        } catch (e) {
          console.warn('No se pudo cargar la semana anterior para calificar:', e.message);
        }
      }

      const habilitados = candidatos.filter(
        c => ahora >= c.habilita && esPedidoValido(c.valor) && !c.menuDia?.esFeriado
      );

      const items = habilitados
        .sort((a, b) => a.fecha - b.fecha)
        .flatMap(c => separarComidaYPostre({
          dia: c.dia,
          semana: c.semana,
          fecha: fechaISO(c.fecha),
          anterior: c.semana !== fechaISO(lunesHoy),
          opcion: labelOpcion(c.valor),
          categoria: categoriaDeOpcion(c.valor),
          conPostre: tienePostre(c.valor),
          ...resolverPlato(c.valor, c.menuDia),
        }));

      // Ya calificado: tiene su calificación en "calificaciones"
      const yaCalificado = async (it) =>
        (await getDoc(doc(db, 'calificaciones', idMarca(user.uid, it.semana, it.dia, it.tipo)))).exists();
      const calificados = await Promise.all(items.map(yaCalificado));
      setPendientes(items.filter((_, i) => !calificados[i]));
    } catch (e) {
      console.error('Error al cargar viandas para calificar:', e);
    }
  };

  const abrir = (dia) => {
    setAbierto(abierto === dia ? null : dia);
    setEstrellas(0);
    setSeleccionadas([]);
    setComentario('');
    setError('');
    setGracias(false);
  };

  const toggleEtiqueta = (et) =>
    setSeleccionadas(s => (s.includes(et) ? s.filter(x => x !== et) : [...s, et]));

  const enviar = async (item) => {
    if (!estrellas) {
      setError('Elegí de 1 a 5 estrellas.');
      return;
    }
    setEnviando(true);
    setError('');
    try {
      const user = getAuth().currentUser;
      const perfilSnap = await getDoc(doc(db, 'users', user.uid));
      const perfil = perfilSnap.exists() ? perfilSnap.data() : {};

      const calificacion = {
        semana: item.semana,
        dia: item.dia,
        fecha: item.fecha,
        categoria: item.categoria,
        opcion: item.opcion,
        plato: item.plato,
        postre: item.postre,
        // "comida" o "postre": el postre se califica aparte (plato queda como referencia)
        tipo: item.tipo,
        estrellas,
        etiquetas: seleccionadas,
        comentario: comentario.trim().slice(0, MAX_COMENTARIO),
        creado: serverTimestamp(),
      };

      const empleado = {
        uid: user.uid,
        nombre: perfil.nombre || '',
        apellido: perfil.apellido || '',
        legajo: perfil.legajo || '',
      };

      // 1) Calificación con los datos del empleado, en la base del cliente
      await setDoc(doc(db, 'calificaciones', idMarca(user.uid, item.semana, item.dia, item.tipo)), {
        ...calificacion,
        ...empleado,
        usuario: perfil.usuario || '',
        email: perfil.email || user.email || '',
      });

      // 2) Copia en el catálogo central, para el panel del dueño de Beti Jai (todos los clientes).
      //    Las reglas del catálogo dejan a los clientes solo AGREGAR calificaciones; leerlas
      //    puede únicamente la cuenta del dueño.
      //    Si falla, la calificación ya quedó guardada en la base del cliente.
      try {
        await asegurarSesionCatalogo();
        await addDoc(collection(catalogDb, 'calificaciones'), {
          ...calificacion,
          ...empleado,
          cliente: CLIENTE_ID,
          clienteNombre: CLIENTE_NOMBRE,
        });
      } catch (e) {
        console.warn('No se pudo copiar la calificación al catálogo:', e.message);
      }

      setPendientes(p => p.filter(x => x.key !== item.key));
      setAbierto(null);
      setGracias(true);
    } catch (e) {
      console.error('Error al enviar calificación:', e);
      setError('No se pudo enviar la calificación. Probá de nuevo en un rato.');
    } finally {
      setEnviando(false);
    }
  };

  if (!pendientes.length) {
    return gracias ? <div className="calificar-gracias">¡Gracias por tu calificación!</div> : null;
  }

  return (
    <div className="calificar-viandas">
      <h2>Calificá tus viandas</h2>
      <p className="calificar-sub">Tu calificación queda registrada con tu nombre. Nos ayuda a mejorar la comida.</p>
      {gracias && <div className="calificar-gracias">¡Gracias por tu calificación!</div>}

      {pendientes.map(item => (
        <div key={item.key} className={`calificar-item${abierto === item.key ? ' abierto' : ''}`}>
          <button type="button" className="calificar-item-header" onClick={() => abrir(item.key)}>
            <span className="calificar-dia">{DIAS_LABEL[item.dia]}{item.anterior ? ' pasado' : ''}</span>
            {item.tipo === 'postre' ? (
              <span className="calificar-plato">
                <strong>{item.postreDelDia ? 'POSTRE DEL DÍA' : 'POSTRE'}</strong>
                {item.postre ? ` · ${item.postre}` : ''}
              </span>
            ) : (
              <span className="calificar-plato">
                <strong>{item.categoria}</strong>
                {item.plato && item.plato.toUpperCase() !== item.categoria ? ` · ${item.plato}` : ''}
              </span>
            )}
            <span className="calificar-accion">{abierto === item.key ? 'Cerrar' : 'Calificar'}</span>
          </button>

          {abierto === item.key && (
            <div className="calificar-form">
              <Estrellas
                valor={estrellas}
                onChange={setEstrellas}
                label={item.tipo === 'postre' ? 'Puntuación del postre' : 'Puntuación de la comida'}
              />

              {etiquetas && (
                <Etiquetas
                  opciones={etiquetas[item.tipo]}
                  estrellas={estrellas}
                  seleccionadas={seleccionadas}
                  onToggle={toggleEtiqueta}
                />
              )}

              <textarea
                className="calificar-comentario"
                placeholder="Comentario (opcional)"
                maxLength={MAX_COMENTARIO}
                value={comentario}
                onChange={e => setComentario(e.target.value)}
                rows={3}
              />

              {error && <div className="calificar-error">{error}</div>}

              <button type="button" className="calificar-enviar" disabled={enviando} onClick={() => enviar(item)}>
                {enviando ? 'Enviando...' : 'Enviar calificación'}
              </button>
            </div>
          )}
        </div>
      ))}
    </div>
  );
};

export default CalificarViandas;
