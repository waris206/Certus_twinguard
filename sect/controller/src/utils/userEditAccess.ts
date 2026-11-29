const accessLevels: Record<string, number> = {
    member: 1,
    manager: 2,
    admin: 3,
    superadmin: 4,
};

export const isKnownRole = (role: unknown): role is string =>
    typeof role === 'string' && Object.prototype.hasOwnProperty.call(accessLevels, role);

// Fail closed. Comparisons with an unknown role used to come out "allowed" (undefined < 3 is
// false), so an invited user ("user") or a disabled one ("unauthorized") passed every admin
// check. An unknown role now has level 0: no rights as the one acting, and the lowest rank as
// the one being edited (so an admin can still manage such an account).
const level = (role: unknown): number => (isKnownRole(role) ? accessLevels[role] : 0);

/** May someone with activeUserRole edit someone with otherUserRole? Only a strictly lower rank. */
export const checkUserEditAccess = (activeUserRole: string, otherUserRole: string): boolean =>
    isKnownRole(activeUserRole) && level(activeUserRole) > level(otherUserRole);

/** May someone with activeUserRole use the admin side of the console (users, policies, gateways...)? */
export const clientSideEditAccess = (activeUserRole: string): boolean =>
    level(activeUserRole) >= accessLevels.admin;
