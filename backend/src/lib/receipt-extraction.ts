import sharp from "sharp"
import { z } from "zod"
import { isValidBarcode, normalizeBarcode } from "./barcode"
import type { CategoryContext } from "./category-history"

// Ordem de escolha: com ANTHROPIC_API_KEY definida, a leitura é feita na Claude;
// sem ela, com GROQ_API_KEY, na Groq; sem nenhuma, num servidor Ollama (local ou cloud).
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY?.trim() || null
const CLAUDE_MODEL = process.env.CLAUDE_MODEL ?? "claude-sonnet-5-6"
const GROQ_API_KEY = process.env.GROQ_API_KEY?.trim() || null
const GROQ_MODEL = process.env.GROQ_MODEL ?? "qwen/qwen3.8-27b"
const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434"
const OLLAMA_MODEL = process.env.OLLAMA_MODEL ?? "gemma4:31b-cloud"

// Comprovantes fotografados pelo celular passam fácil de 4000px; reduzimos
// pra diminuir o payload enviado ao modelo sem perder legibilidade do texto.
const MAX_IMAGE_DIMENSION = 2000

// No plano gratuito a Groq limita os tokens por minuto (cada comprovante usa
// ~2.500). Esperas curtas acontecem quando se lê vários seguidos: o app espera
// e tenta de novo; esperas maiores viram aviso para o usuário.
const GROQ_MAX_WAIT_SECONDS = 30
const CLAUDE_MAX_WAIT_SECONDS = 30
const REQUEST_TIMEOUT_MS = 90_000

export class ReceiptRateLimitError extends Error {
  readonly retryAfterSeconds: number
  constructor(retryAfterSeconds: number) {
    super("Limite de leituras da IA atingido")
    this.retryAfterSeconds = retryAfterSeconds
  }
}

export interface ReceiptExtraction {
  amountGuess: number | null
  dateGuess: string | null
  categoryGuess: string | null
  newCategoryGuess: string | null
  barcodeGuess: string | null
  payeeGuess: string | null
}

const llmResultSchema = z.object({
  amount: z
    .union([z.number(), z.string()])
    .nullable()
    .transform((value) => (value === null ? null : Number(value))),
  date: z.string().nullable(),
  category: z.string().nullable(),
  newCategory: z.string().nullable().optional(),
  barcode: z.string().nullable().optional(),
  payee: z.string().nullable().optional(),
})
type LlmResult = z.infer<typeof llmResultSchema>

// O Ollama só decodifica JPEG/PNG, então normalizamos qualquer upload
// (inclusive WebP) para JPEG antes de enviar.
async function toJpegBase64(buffer: Buffer): Promise<string> {
  const jpeg = await sharp(buffer)
    .rotate()
    .resize(MAX_IMAGE_DIMENSION, MAX_IMAGE_DIMENSION, { fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 90 })
    .toBuffer()
  return jpeg.toString("base64")
}

// O modelo (com visão) lê a imagem do comprovante diretamente e devolve os
// campos já interpretados — sem etapa separada de OCR.
//
// A IA escolhe a categoria entre as já cadastradas (category) e só sugere
// uma nova (newCategory) quando nenhuma tem relação com o pagamento. Os
// exemplos de beneficiário → categoria vêm das despesas já registradas.
// Quando ela não acerta, a rota ainda tenta o histórico
// (lib/category-history.ts) usando o código de barras e o beneficiário.
function buildPrompt(context: CategoryContext): string {
  const categoryList =
    context.categories.length > 0
      ? context.categories.map((name) => `- "${name}"`).join("\n")
      : "(nenhuma cadastrada)"
  const examples =
    context.examples.length > 0
      ? `\n\nPagamentos já registrados (beneficiário → categoria usada):\n${context.examples
          .map(({ payee, category }) => `- ${payee} → "${category}"`)
          .join("\n")}`
      : ""

  return `A imagem é um comprovante de pagamento (lotérica brasileira). Extraia:
- amount: o valor pago, como número decimal (ex.: 1483.80)
- date: a data do pagamento (não a de vencimento), no formato YYYY-MM-DD
- barcode: a linha digitável (os números do código de barras) copiada exatamente como aparece, com os espaços e pontos, até o último dígito
- payee: o nome do beneficiário, empresa ou órgão que recebeu o pagamento
- category: a categoria do pagamento, escolhida da lista abaixo
- newCategory: só quando nenhuma categoria da lista tiver relação com o pagamento

Categorias de despesa já cadastradas (da usada mais recentemente para a menos recente):
${categoryList}${examples}

Regras para category:
- Use exatamente o nome de uma categoria da lista sempre que o pagamento tiver relação com ela, mesmo que o comprovante use outro nome. Exemplos: companhia de água/saneamento (Iguá, Deso, Sabesp...) → a categoria de água; distribuidora de energia (Energisa, Enel, Cemig...) → a categoria de energia; guia DAS/Simples Nacional → a categoria do Simples; DARF → a categoria DARF; honorários de escritório de contabilidade → a categoria do contador; operadora de telefone/internet → a categoria de internet ou telefone.
- Se mais de uma categoria da lista servir, use a que aparece primeiro (a usada mais recentemente).
- Só quando nenhuma categoria da lista tiver relação: category = null e newCategory = um nome curto e genérico para a categoria nova (ex.: "Material de Escritório"), não o nome da empresa.

Use null para qualquer campo que não esteja legível na imagem.

Responda só com o JSON: {"amount": <número decimal ou null>, "date": <YYYY-MM-DD ou null>, "barcode": <texto da linha digitável ou null>, "payee": <texto curto ou null>, "category": <nome da lista ou null>, "newCategory": <texto curto ou null>}`
}

function parseLlmJson(raw: string): LlmResult {
  // Alguns modelos ignoram o pedido de JSON puro e embrulham a resposta em
  // ```json ... ``` (ou mandam o raciocínio em <think>), então limpamos antes.
  const json = raw
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
  const parsed = llmResultSchema.safeParse(JSON.parse(json))
  if (!parsed.success) throw new Error("Resposta do modelo em formato inesperado")
  return parsed.data
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function interpretWithGroq(apiKey: string, imageBase64: string, prompt: string): Promise<LlmResult> {
  const body = JSON.stringify({
    model: GROQ_MODEL,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: prompt },
          { type: "image_url", image_url: { url: `data:image/jpeg;base64,${imageBase64}` } },
        ],
      },
    ],
    temperature: 0,
    response_format: { type: "json_object" },
    // Sem raciocínio a resposta sai em ~1s e, nos testes, igualmente certa.
    // (Pedir só os dígitos fazia o modelo largar o último dígito das guias de
    // 48; copiando com os espaços ele lê a linha inteira — ver buildPrompt.)
    reasoning_effort: "none",
  })

  for (let attempt = 0; ; attempt++) {
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })

    if (response.status === 429) {
      const wait = Math.ceil(Number(response.headers.get("retry-after")) || GROQ_MAX_WAIT_SECONDS)
      if (attempt >= 2 || wait > GROQ_MAX_WAIT_SECONDS) throw new ReceiptRateLimitError(wait)
      await sleep((wait + 1) * 1000)
      continue
    }
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300)
      throw new Error(`Erro ao consultar a Groq: ${response.status} ${detail}`)
    }

    const data = (await response.json()) as { choices?: { message?: { content?: string | null } }[] }
    return parseLlmJson(data.choices?.[0]?.message?.content ?? "")
  }
}

// A Claude lê a imagem (JPEG, já normalizada por toJpegBase64) e devolve o JSON
// como texto. Segue a mesma regra de espera da Groq para limite de uso.
async function interpretWithClaude(apiKey: string, imageBase64: string, prompt: string): Promise<LlmResult> {
  const body = JSON.stringify({
    model: CLAUDE_MODEL,
    max_tokens: 1024,
    temperature: 0,
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data: imageBase64 } },
          { type: "text", text: prompt },
        ],
      },
    ],
  })

  for (let attempt = 0; ; attempt++) {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })

    if (response.status === 429) {
      const wait = Math.ceil(Number(response.headers.get("retry-after")) || CLAUDE_MAX_WAIT_SECONDS)
      if (attempt >= 2 || wait > CLAUDE_MAX_WAIT_SECONDS) throw new ReceiptRateLimitError(wait)
      await sleep((wait + 1) * 1000)
      continue
    }
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300)
      throw new Error(`Erro ao consultar a Claude: ${response.status} ${detail}`)
    }

    const data = (await response.json()) as { content?: { type: string; text?: string }[] }
    const text = data.content?.find((block) => block.type === "text")?.text ?? ""
    return parseLlmJson(text)
  }
}

async function interpretWithOllama(imageBase64: string, prompt: string): Promise<LlmResult> {
  const response = await fetch(`${OLLAMA_URL}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: OLLAMA_MODEL, prompt, images: [imageBase64], stream: false, format: "json" }),
  })
  if (!response.ok) throw new Error(`Erro ao consultar o Ollama: ${response.status}`)

  const { response: raw } = (await response.json()) as { response: string }
  return parseLlmJson(raw)
}

export async function extractReceiptDataServer(buffer: Buffer, context: CategoryContext): Promise<ReceiptExtraction> {
  const image = await toJpegBase64(buffer)
  const prompt = buildPrompt(context)
  const llmResult = ANTHROPIC_API_KEY
    ? await interpretWithClaude(ANTHROPIC_API_KEY, image, prompt)
    : GROQ_API_KEY
      ? await interpretWithGroq(GROQ_API_KEY, image, prompt)
      : await interpretWithOllama(image, prompt)
  const barcode = normalizeBarcode(llmResult.barcode)
  return {
    amountGuess: llmResult.amount,
    dateGuess: llmResult.date,
    categoryGuess: llmResult.category?.trim() || null,
    newCategoryGuess: llmResult.newCategory?.trim() || null,
    barcodeGuess: barcode && isValidBarcode(barcode) ? barcode : null,
    // Mesmo limite do campo payee na rota de transações.
    payeeGuess: llmResult.payee?.trim().slice(0, 200) || null,
  }
}
