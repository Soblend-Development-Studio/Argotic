import { encodeQr } from './qr-code.ts'

const BLACK_ON_WHITE = '\x1b[30;107m'
const RESET = '\x1b[0m'
/** The standard asks for four empty squares around, but two are enough on a screen. */
const MARGIN = 2

/** Draws a text as a QR code for a terminal. Each character holds two squares, one over another. */
export function renderQr(text: string): string {
  const matrix = encodeQr(text)
  const isDark = (row: number, column: number) => matrix[row]?.[column] ?? false
  const lines: string[] = []
  for (let row = -MARGIN; row < matrix.length + MARGIN; row += 2) {
    let line = ''
    for (let column = -MARGIN; column < matrix.length + MARGIN; column++) {
      const upper = isDark(row, column)
      const lower = isDark(row + 1, column)
      line += upper ? (lower ? '█' : '▀') : lower ? '▄' : ' '
    }
    lines.push(BLACK_ON_WHITE + line + RESET)
  }
  return lines.join('\n')
}
