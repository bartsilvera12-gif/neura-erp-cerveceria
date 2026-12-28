import "server-only";
import { createServiceRoleClient } from "@/lib/supabase/service-admin";
import { getAuthUserForApiRoute } from "@/lib/auth/get-auth-user-for-api-route";
import { resolveUsuarioErpFromAuthUser } from "@/lib/auth/resolve-usuario-erp";
import { resolveApiAuthContext } from "@/lib/middleware/api-auth-context";
import { isBootstrapSuperAdminEmail } from "@/lib/auth/super-admin-bootstrap-email";
import { resolveEffectiveModules } from "@/lib/modulos/resolve-effective-modules";

export type ProyectosApiAuth =
  | { ok: true; empresaId: string; usuarioCatalogId: string; rol: string | null; sucursal_id: string | null; sucursal_consolidada?: boolean }
  | { ok: false; status: number; message: string };

export async function requireProyectosApiAccess(request: Request): Promise<ProyectosApiAuth> {
  const user = await getAuthUserForApiRoute(request);
  if (!user?.id) {
    return { ok: false, status: 401, message: "No autenticado" };
  }

  const catalog = createServiceRoleClient();
  const usuario = await resolveUsuarioErpFromAuthUser(catalog, user);

  if (!usuario?.empresa_id) {
    if (isBootstrapSuperAdminEmail(user.email)) {
      return { ok: false, status: 403, message: "Seleccioná una empresa para usar Proyectos" };
    }
    return { ok: false, status: 403, message: "Usuario sin empresa" };
  }

  // Sucursal ACTIVA (cookie neura_sucursal validada contra usuario_sucursales), no la predeterminada.
  const ctxRes = await resolveApiAuthContext(request);
  const suc = ctxRes.ok
    ? { sucursal_id: ctxRes.ctx.sucursal_id ?? null, sucursal_consolidada: ctxRes.ctx.sucursal_consolidada ?? false }
    : { sucursal_id: usuario.sucursal_predeterminada_id ?? null, sucursal_consolidada: false };

  const rol = (usuario.rol ?? "").trim();
  if (rol === "super_admin") {
    return { ok: true, empresaId: usuario.empresa_id, usuarioCatalogId: usuario.id, rol, ...suc };
  }

  if (isBootstrapSuperAdminEmail(user.email)) {
    return { ok: true, empresaId: usuario.empresa_id, usuarioCatalogId: usuario.id, rol, ...suc };
  }

  const modulos = await resolveEffectiveModules(catalog, {
    id: usuario.id,
    empresa_id: usuario.empresa_id,
    rol: usuario.rol,
  });
  const slugs = new Set(modulos.map((m) => (m.slug ?? "").trim().toLowerCase()));
  if (!slugs.has("proyectos")) {
    return { ok: false, status: 403, message: "Sin acceso al módulo Proyectos" };
  }

  return { ok: true, empresaId: usuario.empresa_id, usuarioCatalogId: usuario.id, rol: usuario.rol, ...suc };
}
