// Aceita o código de barras (44 dígitos) ou a linha digitável (47 dígitos em
// boleto bancário, 48 em guia de arrecadação) e devolve só os dígitos, ou
// null se o tamanho não bater com nenhum dos formatos.
export function normalizeBarcode(raw: string | null | undefined): string | null {
  const digits = (raw ?? "").replace(/\D/g, "")
  return [44, 47, 48].includes(digits.length) ? digits : null
}

// Converte a linha digitável para o código de barras de 44 dígitos, que é
// onde as posições da FEBRABAN valem.
function toBarcode44(digits: string): string {
  if (digits.length === 48) {
    // Arrecadação: 4 blocos de 11 dígitos + 1 dígito verificador cada.
    return digits.slice(0, 11) + digits.slice(12, 23) + digits.slice(24, 35) + digits.slice(36, 47)
  }
  if (digits.length === 47) {
    // Boleto bancário: banco+moeda, DV geral, fator+valor, campo livre.
    return (
      digits.slice(0, 4) +
      digits.slice(32, 33) +
      digits.slice(33, 47) +
      digits.slice(4, 9) +
      digits.slice(10, 20) +
      digits.slice(21, 31)
    )
  }
  return digits
}

// Módulo 10 da FEBRABAN: pesos 2,1,2,1... da direita pra esquerda, somando
// os algarismos de cada produto.
function mod10(digits: string): number {
  let sum = 0
  for (let i = 0; i < digits.length; i++) {
    const product = Number(digits[digits.length - 1 - i]) * (i % 2 === 0 ? 2 : 1)
    sum += product > 9 ? product - 9 : product
  }
  return (10 - (sum % 10)) % 10
}

// Módulo 11 da FEBRABAN: pesos 2 a 9 da direita pra esquerda. Os dois
// formatos só diferem no que fazer quando a conta dá 10 ou 11.
function mod11(digits: string, kind: "arrecadacao" | "bancario"): number {
  let sum = 0
  for (let i = 0; i < digits.length; i++) {
    sum += Number(digits[digits.length - 1 - i]) * (2 + (i % 8))
  }
  const dv = 11 - (sum % 11)
  if (dv >= 10) return kind === "bancario" ? 1 : 0
  return dv
}

// Confere os dígitos verificadores. A IA às vezes pula ou troca um dígito ao
// ler o código; um código que não fecha é descartado em vez de salvo errado.
export function isValidBarcode(raw: string | null | undefined): boolean {
  const digits = normalizeBarcode(raw)
  if (!digits) return false

  if (digits[0] === "8") {
    if (digits.length === 47) return false
    // Arrecadação: o 3º dígito diz se os DVs são módulo 10 (6, 7) ou 11 (8, 9).
    const useMod10 = digits[2] === "6" || digits[2] === "7"
    if (!useMod10 && digits[2] !== "8" && digits[2] !== "9") return false
    const dv = (part: string) => (useMod10 ? mod10(part) : mod11(part, "arrecadacao"))
    if (digits.length === 48) {
      for (let block = 0; block < 4; block++) {
        const part = digits.slice(block * 12, block * 12 + 11)
        if (dv(part) !== Number(digits[block * 12 + 11])) return false
      }
    }
    const barcode = toBarcode44(digits)
    return dv(barcode.slice(0, 3) + barcode.slice(4)) === Number(barcode[3])
  }

  if (digits.length === 48) return false
  if (digits.length === 47) {
    // Boleto bancário: os três primeiros campos têm DV próprio (módulo 10).
    const fields: [number, number][] = [
      [0, 9],
      [10, 20],
      [21, 31],
    ]
    for (const [start, end] of fields) {
      if (mod10(digits.slice(start, end)) !== Number(digits[end])) return false
    }
  }
  const barcode = toBarcode44(digits)
  return mod11(barcode.slice(0, 4) + barcode.slice(5), "bancario") === Number(barcode[4])
}

// Identifica quem emitiu a guia. Cada guia tem um código de barras diferente,
// mas nas guias de arrecadação (começam com 8: DAS, FGTS, GPS, água, luz...)
// o segmento e o código da empresa/órgão se repetem entre um mês e outro.
// Em boleto bancário o campo que identifica o beneficiário varia de banco
// pra banco, então não dá pra extrair com segurança — aí devolve null e a
// sugestão cai no beneficiário.
export function barcodeIssuerKey(raw: string | null | undefined): string | null {
  const digits = normalizeBarcode(raw)
  if (!digits) return null

  const barcode = toBarcode44(digits)
  if (barcode[0] !== "8") return null

  const segment = barcode[1]
  // Segmento 6 identifica a empresa pelos 8 primeiros dígitos do CNPJ;
  // os demais, por um código de 4 dígitos (posições 16-19).
  const issuer = segment === "6" ? barcode.slice(15, 23) : barcode.slice(15, 19)
  return `${segment}:${issuer}`
}
