export const permissionModules = ['users','dashboard','items','warehouses','receipts','issues','transfers','requisitions','machines','fuel-oil','stocktake','reports','settings','app-state','repairs'];
export const permissionActions = ['read','create','update','delete','approve'];
export const defaultRolePermissions = {
  accountant: Object.fromEntries(permissionModules.map(module => [module, ['dashboard','items','warehouses','receipts','issues','transfers','requisitions','machines','fuel-oil','stocktake','reports','app-state','repairs'].includes(module) ? ['read'] : []])),
  storekeeper: Object.fromEntries(permissionModules.map(module => [module, module === 'app-state' ? ['read','update'] : ['settings','users'].includes(module) ? ['read'] : ['read','create','update','approve']]))
};
export function normalizeRolePermissions(role, value) {
  if (role === 'manager') return Object.fromEntries(permissionModules.map(module => [module, permissionActions]));
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return Object.fromEntries(permissionModules.map(module => {
    const allowed = Array.isArray(source[module]) ? source[module] : (module === 'repairs' ? (defaultRolePermissions[role]?.[module] || []) : []);
    const safe = [...new Set(allowed.filter(action => permissionActions.includes(action)))].filter(action => !(role === 'accountant' && action !== 'read'));
    if (module === 'app-state') return [module, role === 'accountant' ? ['read'] : ['read','update']];
    return [module, safe];
  }));
}
