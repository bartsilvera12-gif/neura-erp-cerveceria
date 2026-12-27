/**
 * Cuenta abierta de una mesa: lógica pura, sin base ni red.
 *
 * COMO SE GUARDA
 * Una mesa abierta es un PEDIDO (`proyectos`) con sus ítems en
 * `brief_data.items`. No hay tabla nueva a propósito: ese pedido es el mismo
 * que la Caja ya sabe cobrar (`/ventas/nueva?pedido_id=…` precarga sus ítems,
 * cobra, descuenta stock y marca el pedido como facturado). Cerrar una mesa es
 * mandar ese pedido a Caja, nada más.
 *
 * RONDAS
 * Cada vez que se agregan productos a la mesa es una ronda. El ítem guarda en
 * qué ronda entró para que la comanda imprima SOLO lo nuevo: si a la ronda 3 se
 * le imprimiera todo, la cocina volvería a preparar lo de la ronda 1.
 *
 * El stock baja AL SERVIR cada ronda, no al cobrar: una mesa puede estar
 * abierta tres horas y durante toda esa noche el sistema diría que hay granel
 * que ya se sirvió. Lo hace `stock-mesa.ts`; acá sólo vive la cuenta.
 */

export type ItemMesa = {
  /** Identificador propio de ESTA línea (no del producto): dos Amber Ale de rondas distintas tienen ids distintos. */
  id?: string;
  producto_id: string;
  producto_nombre: string;
  sku: string | null;
  cantidad: number;
  precio_venta: number;
  total_linea: number;
  /** Ronda en la que se pidió. 1 es la primera. */
  ronda: number;
  /** Para este plato/trago en particular ("sin hielo"). */
  observacion?: string | null;
  /**
   * Quién consumió esto ("Persona 1", "JUAN"). Vacío = sin asignar. Con más de
   * uno, el ítem es compartido y se reparte en partes iguales entre ellos.
   */
  comensales?: string[];
  /** Regalo / sin costo: figura en la mesa a Gs. 0, baja stock y no se cobra. */
  cortesia?: boolean;
};

export type ItemNuevo = {
  producto_id: string;
  producto_nombre: string;
  sku?: string | null;
  cantidad: number;
  precio_venta: number;
  observacion?: string | null;
  comensales?: string[];
  cortesia?: boolean;
};

/** Normaliza una lista de comensales: sin vacíos, sin repetidos, nombres cortos. */
export function normalizarComensales(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const r of raw) {
    const n = String(r ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
    if (n && !out.some((x) => x.toLowerCase() === n.toLowerCase())) out.push(n);
  }
  return out;
}

function num(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Normaliza lo que vino de `brief_data.items`, que es jsonb y puede traer cualquier cosa. */
export function leerItems(raw: unknown): ItemMesa[] {
  if (!Array.isArray(raw)) return [];
  const items: ItemMesa[] = [];
  for (let pos = 0; pos < raw.length; pos++) {
    const r = raw[pos];
    if (r == null || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    const producto_id = typeof o.producto_id === "string" ? o.producto_id : "";
    if (!producto_id) continue;
    const cantidad = num(o.cantidad);
    const precio = num(o.precio_venta);
    items.push({
      id: typeof o.id === "string" && o.id !== "" ? o.id : `l${pos}`,
      producto_id,
      producto_nombre: typeof o.producto_nombre === "string" ? o.producto_nombre : "",
      sku: typeof o.sku === "string" ? o.sku : null,
      cantidad,
      precio_venta: precio,
      // Los ítems viejos (pedidos creados antes de las mesas) no tienen ronda:
      // se les asigna la 1 para que sigan sumando y se puedan imprimir.
      total_linea: o.total_linea != null ? num(o.total_linea) : cantidad * precio,
      ronda: Number.isInteger(o.ronda) && num(o.ronda) >= 1 ? num(o.ronda) : 1,
      observacion: typeof o.observacion === "string" && o.observacion.trim() !== "" ? o.observacion.trim() : null,
      comensales: normalizarComensales(o.comensales),
      ...(o.cortesia === true ? { cortesia: true } : {}),
    });
  }
  return items;
}

/** La ronda que le toca a lo próximo que se agregue. */
export function siguienteRonda(items: ItemMesa[]): number {
  return items.reduce((max, i) => Math.max(max, i.ronda), 0) + 1;
}

export function itemsDeRonda(items: ItemMesa[], ronda: number): ItemMesa[] {
  return items.filter((i) => i.ronda === ronda);
}

/** Rondas existentes, de la más vieja a la más nueva. */
export function rondas(items: ItemMesa[]): number[] {
  return [...new Set(items.map((i) => i.ronda))].sort((a, b) => a - b);
}

export function totalMesa(items: ItemMesa[]): number {
  return items.reduce((a, i) => a + i.total_linea, 0);
}

export type ResultadoRonda =
  | { ok: true; items: ItemMesa[]; ronda: number }
  | { ok: false; error: string };

/**
 * Agrega una ronda a la cuenta. Devuelve la lista COMPLETA de ítems (la vieja
 * más la nueva), porque es lo que se guarda en `brief_data.items`.
 *
 * Las líneas no se fusionan con las de rondas anteriores aunque sean el mismo
 * producto: dos chops pedidos en momentos distintos son dos comandas distintas,
 * y fusionarlos haría que la segunda comanda imprimiera "2 chops" cuando sólo
 * hay que servir uno.
 */
export function agregarRonda(itemsActuales: ItemMesa[], nuevos: ItemNuevo[]): ResultadoRonda {
  if (!Array.isArray(nuevos) || nuevos.length === 0) {
    return { ok: false, error: "No hay productos para agregar." };
  }
  const ronda = siguienteRonda(itemsActuales);
  const agregados: ItemMesa[] = [];
  for (const n of nuevos) {
    const producto_id = typeof n?.producto_id === "string" ? n.producto_id.trim() : "";
    if (!producto_id) return { ok: false, error: "Hay un producto sin identificar." };
    const cantidad = num(n.cantidad);
    if (!(cantidad > 0)) {
      return { ok: false, error: `La cantidad de ${n.producto_nombre || "un producto"} debe ser mayor a 0.` };
    }
    const esCortesia = n.cortesia === true;
    const precio = esCortesia ? 0 : num(n.precio_venta);
    if (precio < 0) {
      return { ok: false, error: `El precio de ${n.producto_nombre || "un producto"} no puede ser negativo.` };
    }
    agregados.push({
      id: `l-${ronda}-${Date.now().toString(36)}-${agregados.length}-${Math.random().toString(36).slice(2, 8)}`,
      producto_id,
      producto_nombre: typeof n.producto_nombre === "string" ? n.producto_nombre : "",
      sku: typeof n.sku === "string" && n.sku.trim() !== "" ? n.sku.trim() : null,
      cantidad,
      precio_venta: precio,
      total_linea: Math.round(cantidad * precio),
      ronda,
      observacion:
        typeof n.observacion === "string" && n.observacion.trim() !== "" ? n.observacion.trim() : null,
      comensales: normalizarComensales(n.comensales),
      ...(esCortesia ? { cortesia: true } : {}),
    });
  }
  return { ok: true, items: [...itemsActuales, ...agregados], ronda };
}

/** Asigna (o reasigna) los comensales de una línea. No toca stock ni rondas. */
export function asignarComensales(
  items: ItemMesa[],
  indice: number,
  comensales: unknown,
  lineaId?: string
): { ok: true; items: ItemMesa[] } | { ok: false; error: string } {
  if (lineaId) {
    const k = items.findIndex((it) => it.id === lineaId);
    if (k >= 0) indice = k;
  }
  if (!Number.isInteger(indice) || indice < 0 || indice >= items.length) {
    return { ok: false, error: "Esa línea no existe." };
  }
  const nombres = normalizarComensales(comensales);
  return { ok: true, items: items.map((it, i) => (i === indice ? { ...it, comensales: nombres } : it)) };
}

/**
 * COBRO POR PARTES
 * Una "parte" es lo que paga una persona, con su propia venta. Se identifica con
 * una clave que se guarda en la metadata del pedido al cobrarla:
 *   · `c:Persona 1` → lo asignado a ese comensal (`c:` solo = sin asignar).
 *   · `i:2/3`       → la parte 2 de 3 iguales.
 */
export type LineaParte = {
  producto_id: string;
  producto_nombre: string;
  sku: string | null;
  cantidad: number;
  precio_venta: number;
  total_linea: number;
};

export type ParteCuenta = { clave: string; etiqueta: string; total: number };

export const SIN_ASIGNAR = "Sin asignar";

/** Reparte `total` en `n` partes que suman exacto: el resto va a las primeras. */
function repartir(total: number, n: number, k: number): number {
  const base = Math.floor(total / n);
  const resto = total - base * n;
  return base + (k <= resto ? 1 : 0);
}

function redondear4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

function lineaDe(it: ItemMesa, total: number, fraccion: number): LineaParte {
  const cantidad = redondear4(it.cantidad * fraccion);
  return {
    producto_id: it.producto_id,
    producto_nombre: it.producto_nombre,
    sku: it.sku,
    cantidad,
    precio_venta: cantidad > 0 ? total / cantidad : 0,
    total_linea: total,
  };
}

/** Nombres de comensales usados en la cuenta, en el orden en que aparecen. */
export function comensalesDeItems(items: ItemMesa[]): string[] {
  const out: string[] = [];
  for (const it of items) for (const c of it.comensales ?? []) if (!out.includes(c)) out.push(c);
  return out;
}

/** Líneas y total que le tocan a un comensal (`nombre` "" = sin asignar). */
export function lineasDeComensal(items: ItemMesa[], nombre: string): LineaParte[] {
  const out: LineaParte[] = [];
  for (const it of items) {
    const cs = it.comensales ?? [];
    if (nombre === "") {
      if (cs.length === 0 && it.cantidad > 0) out.push(lineaDe(it, it.total_linea, 1));
      continue;
    }
    const pos = cs.indexOf(nombre);
    if (pos < 0) continue;
    const total = repartir(it.total_linea, cs.length, pos + 1);
    out.push(lineaDe(it, total, 1 / cs.length));
  }
  return out;
}

export function lineasDeParteIgual(items: ItemMesa[], k: number, n: number): LineaParte[] {
  return items
    .filter((it) => it.cantidad > 0)
    .map((it) => lineaDe(it, repartir(it.total_linea, n, k), 1 / n));
}

export function totalLineas(l: LineaParte[]): number {
  return l.reduce((a, x) => a + x.total_linea, 0);
}

export function esClaveParte(clave: string): boolean {
  return /^c:/.test(clave) || /^i:\d+\/\d+$/.test(clave);
}

/** Las líneas de una parte, o null si la clave no es válida para esta cuenta. */
export function lineasDeParte(items: ItemMesa[], clave: string): LineaParte[] | null {
  const m = /^i:(\d+)\/(\d+)$/.exec(clave);
  if (m) {
    const k = Number(m[1]);
    const n = Number(m[2]);
    if (n < 2 || n > 30 || k < 1 || k > n) return null;
    return lineasDeParteIgual(items, k, n);
  }
  if (clave.startsWith("c:")) {
    const nombre = clave.slice(2);
    const l = lineasDeComensal(items, nombre);
    return l.length > 0 ? l : null;
  }
  return null;
}

/** Todas las partes de la cuenta según el modo (por comensal o iguales). */
export function partesDeCuenta(items: ItemMesa[], modo: "comensales" | "iguales", partes?: number): ParteCuenta[] {
  if (modo === "iguales") {
    const n = Math.min(30, Math.max(2, Math.floor(partes ?? 2)));
    return Array.from({ length: n }, (_, i) => ({
      clave: `i:${i + 1}/${n}`,
      etiqueta: `Parte ${i + 1} de ${n}`,
      total: totalLineas(lineasDeParteIgual(items, i + 1, n)),
    }));
  }
  const nombres = comensalesDeItems(items);
  const res: ParteCuenta[] = nombres.map((n) => ({
    clave: `c:${n}`,
    etiqueta: n,
    total: totalLineas(lineasDeComensal(items, n)),
  }));
  const sin = lineasDeComensal(items, "");
  if (sin.length > 0) res.push({ clave: "c:", etiqueta: SIN_ASIGNAR, total: totalLineas(sin) });
  return res;
}

export type CobroParcial = {
  clave: string;
  venta_id: string;
  venta_numero: string;
  total: number;
  at: string;
};

export type DivisionMesa = { modo: "comensales" | "iguales"; partes?: number };

export function leerCobrosParciales(meta: Record<string, unknown>): CobroParcial[] {
  const raw = meta.cobros_parciales;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r): r is Record<string, unknown> => r != null && typeof r === "object")
    .map((r) => ({
      clave: String(r.clave ?? ""),
      venta_id: String(r.venta_id ?? ""),
      venta_numero: String(r.venta_numero ?? ""),
      total: num(r.total),
      at: String(r.at ?? ""),
    }))
    .filter((r) => r.clave !== "" || r.venta_id !== "");
}

export function leerDivision(meta: Record<string, unknown>): DivisionMesa | null {
  const d = meta.division;
  if (d == null || typeof d !== "object") return null;
  const o = d as Record<string, unknown>;
  if (o.modo === "iguales") return { modo: "iguales", partes: Math.min(30, Math.max(2, Math.floor(num(o.partes)) || 2)) };
  if (o.modo === "comensales") return { modo: "comensales" };
  return null;
}

/**
 * Quita una línea de la cuenta. Sólo de la ÚLTIMA ronda: lo anterior ya salió
 * impreso a la cocina y pudo haberse preparado, así que sacarlo de la cuenta
 * sin avisar es regalar mercadería. Para eso está anular la mesa entera, que
 * deja rastro.
 */
export function quitarItem(
  items: ItemMesa[],
  indice: number
): { ok: true; items: ItemMesa[] } | { ok: false; error: string } {
  if (!Number.isInteger(indice) || indice < 0 || indice >= items.length) {
    return { ok: false, error: "Esa línea no existe." };
  }
  const ultima = items.reduce((max, i) => Math.max(max, i.ronda), 0);
  if (items[indice].ronda !== ultima) {
    return {
      ok: false,
      error:
        "Sólo se puede sacar algo de la última ronda: las anteriores ya salieron impresas a la cocina.",
    };
  }
  return { ok: true, items: items.filter((_, i) => i !== indice) };
}

/** Nombre de mesa normalizado: sin espacios de más, en mayúsculas. */
export function normalizarMesa(raw: unknown): string {
  return String(raw ?? "").trim().replace(/\s+/g, " ").toUpperCase();
}

export function errorMesa(mesa: string): string | null {
  if (mesa === "") return "Poné el número o el nombre de la mesa.";
  if (mesa.length > 40) return "El nombre de la mesa es demasiado largo.";
  return null;
}

/**
 * Modalidad de una cuenta del salón.
 *
 * No es lo mismo una mesa que un pedido para llevar, y la cocina necesita
 * saberlo ANTES de preparar: lo que se lleva va en bolsa, lo de mesa en plato.
 * Si la comanda no lo dice, se arma mal y se descubre cuando el cliente ya está
 * esperando en la barra.
 */
export const MODALIDADES_MESA = ["local", "carry_out", "delivery"] as const;
export type ModalidadMesa = (typeof MODALIDADES_MESA)[number];

export const MODALIDAD_MESA_LABEL: Record<ModalidadMesa, string> = {
  local: "Mesa",
  carry_out: "Para llevar",
  delivery: "Delivery",
};

export function esModalidadMesa(v: unknown): v is ModalidadMesa {
  return typeof v === "string" && (MODALIDADES_MESA as readonly string[]).includes(v);
}

export function normalizarModalidad(raw: unknown): ModalidadMesa {
  return esModalidadMesa(raw) ? raw : "local";
}

/**
 * Cómo se llama la cuenta en las pantallas y en la comanda.
 *
 * Una mesa es "Mesa 7". Lo que se lleva es "Para llevar · JUAN", porque el
 * nombre es lo único que distingue dos pedidos que esperan juntos en la barra.
 */
export function tituloCuenta(modalidad: unknown, mesa: string | null, porCliente = false): string {
  const m = normalizarModalidad(modalidad);
  const nombre = (mesa ?? "").trim();
  // Cuenta abierta por nombre de cliente (consumo en el local): sin "Mesa" adelante.
  if (m === "local" && porCliente) return nombre || "Cliente";
  if (m === "local") return nombre ? `Mesa ${nombre}` : "Mesa";
  return nombre ? `${MODALIDAD_MESA_LABEL[m]} · ${nombre}` : MODALIDAD_MESA_LABEL[m];
}

/** El rótulo que pide cada modalidad al abrir la cuenta. */
export function etiquetaNombreCuenta(modalidad: unknown): string {
  return normalizarModalidad(modalidad) === "local" ? "¿Qué mesa?" : "¿A nombre de quién?";
}
