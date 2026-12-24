/** Powers of two in the field that QR codes use, and their logarithms. */
const EXPONENTS = new Uint8Array(510)
const LOGARITHMS = new Uint8Array(256)

for (let exponent = 0, value = 1; exponent < 255; exponent++) {
  EXPONENTS[exponent] = value
  EXPONENTS[exponent + 255] = value
  LOGARITHMS[value] = exponent
  value = (value << 1) ^ (value & 0x80 ? 0x11d : 0)
}

/** The bytes that allow to read `data` even if some of it cannot be seen. */
export function correctionFor(data: Uint8Array, length: number): Uint8Array {
  const generator = generatorOf(length)
  const remainder = new Uint8Array(length)
  for (const byte of data) {
    const factor = byte ^ remainder[0]
    remainder.copyWithin(0, 1)
    remainder[length - 1] = 0
    for (let index = 0; index < length; index++) {
      remainder[index] ^= multiply(generator[index], factor)
    }
  }
  return remainder
}

/** Coefficients of (x - 2⁰)(x - 2¹)…, without the first one, which is always 1. */
function generatorOf(degree: number): Uint8Array {
  const coefficients = new Uint8Array(degree)
  coefficients[degree - 1] = 1
  for (let root = 0; root < degree; root++) {
    for (let index = 0; index < degree; index++) {
      const next = index + 1 < degree ? coefficients[index + 1] : 0
      coefficients[index] = multiply(coefficients[index], EXPONENTS[root]) ^ next
    }
  }
  return coefficients
}

function multiply(left: number, right: number): number {
  return left === 0 || right === 0 ? 0 : EXPONENTS[LOGARITHMS[left] + LOGARITHMS[right]]
}
