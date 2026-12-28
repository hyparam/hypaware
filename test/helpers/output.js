// @ts-check

/** @returns {{ write(chunk: unknown): boolean, text(): string }} */
export function makeBuf() {
  let value = ''
  return {
    write(chunk) {
      value += String(chunk)
      return true
    },
    text() {
      return value
    },
  }
}
