/**
 * Makes a constructor of plain objects, for the ones whose keys come from outside. V8 keeps the
 * shapes of everything that starts as `{}` in a single table for the process. A big application
 * fills it, and from then on giving a new key to one of those objects takes twenty times longer.
 * The objects of each of these constructors have a table of their own.
 */
export function plainObject<T extends object>(): new () => T {
  const PlainObject = function () {} as unknown as new () => T
  PlainObject.prototype = Object.prototype
  return PlainObject
}
