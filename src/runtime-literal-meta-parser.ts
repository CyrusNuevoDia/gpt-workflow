import { WorkflowLoadError } from "./runtime-workflow-load-error.js"
import type {
  JSONArray,
  JSONObject,
  JSONValue,
  LoadedWorkflowScript,
  WorkflowMeta
} from "./runtime.js"
import { isSafePathSegment } from "./workflow-storage.js"

const NUMBER_LITERAL_PATTERN = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u
const CONTINUED_LITERAL_PATTERN = /^(?:in|instanceof)\b/u
const HEX_DIGIT_PATTERN = /^[0-9a-fA-F]$/u
const IDENTIFIER_START_PATTERN = /^[A-Za-z_$]$/u
const WHITESPACE_PATTERN = /\s/u

export const isPlainJSONObject = (value: unknown): value is JSONObject => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype === null) {
    return true
  }
  if (Object.getPrototypeOf(prototype) !== null) {
    return false
  }
  const objectConstructor = Object.getOwnPropertyDescriptor(
    prototype,
    "constructor"
  )?.value
  return (
    typeof objectConstructor === "function" &&
    objectConstructor.name === "Object"
  )
}

const isDigit = (character: string | undefined): boolean =>
  character !== undefined && character >= "0" && character <= "9"

const isHexDigit = (character: string | undefined): boolean =>
  character !== undefined && HEX_DIGIT_PATTERN.test(character)

const isIdentifierStart = (character: string | undefined): boolean =>
  character !== undefined && IDENTIFIER_START_PATTERN.test(character)

const isIdentifierPart = (character: string | undefined): boolean =>
  isIdentifierStart(character) || isDigit(character)

export class LiteralMetaParser {
  private readonly fileName: string
  private index = 0
  private readonly source: string

  constructor(source: string, fileName: string) {
    this.source = source
    this.fileName = fileName
  }

  parse(): LoadedWorkflowScript {
    this.skipTrivia()
    this.expectWord("export")
    this.expectWord("const")
    this.expectWord("meta")
    this.skipTrivia()
    this.expectCharacter("=")

    const value = this.parseLiteral()
    this.validateMeta(value)

    const sawLineBreak = this.skipTrivia()
    if (this.source[this.index] === ";") {
      this.index += 1
    } else if (this.index < this.source.length && !sawLineBreak) {
      this.fail("meta must be the first complete statement")
    } else if (this.canContinueLiteralExpression()) {
      this.fail("meta must end before the workflow body")
    }

    return {
      body: this.source.slice(this.index),
      meta: value as unknown as WorkflowMeta
    }
  }

  private parseLiteral(): JSONValue {
    this.skipTrivia()
    const character = this.source[this.index]

    if (character === "{") {
      return this.parseObject()
    }
    if (character === "[") {
      return this.parseArray()
    }
    if (character === "'" || character === '"') {
      return this.parseString()
    }
    if (character === "-" || isDigit(character)) {
      return this.parseNumber()
    }

    const word = this.readIdentifier()
    if (word === "true") {
      return true
    }
    if (word === "false") {
      return false
    }
    if (word === "null") {
      return null
    }

    this.fail(
      word
        ? `meta contains non-literal identifier ${JSON.stringify(word)}`
        : "meta value must be a pure object, array, string, number, boolean, or null literal"
    )
  }

  private parseObject(): JSONObject {
    this.expectCharacter("{")
    const result: JSONObject = {}
    this.skipTrivia()

    if (this.source[this.index] === "}") {
      this.index += 1
      return result
    }

    while (this.index < this.source.length) {
      this.skipTrivia()
      if (this.source.startsWith("...", this.index)) {
        this.fail("meta object spreads are not allowed")
      }

      const key = this.parsePropertyKey()
      this.skipTrivia()
      this.expectCharacter(":")
      const value = this.parseLiteral()
      Object.defineProperty(result, key, {
        configurable: true,
        enumerable: true,
        value,
        writable: true
      })

      this.skipTrivia()
      if (this.source[this.index] === "}") {
        this.index += 1
        return result
      }
      this.expectCharacter(",")
      this.skipTrivia()
      if (this.source[this.index] === "}") {
        this.index += 1
        return result
      }
    }

    this.fail("unterminated meta object")
  }

  private parseArray(): JSONArray {
    this.expectCharacter("[")
    const result: JSONArray = []
    this.skipTrivia()

    if (this.source[this.index] === "]") {
      this.index += 1
      return result
    }

    while (this.index < this.source.length) {
      this.skipTrivia()
      if (this.source[this.index] === "," || this.source[this.index] === "]") {
        this.fail("meta arrays cannot contain holes")
      }
      result.push(this.parseLiteral())
      this.skipTrivia()
      if (this.source[this.index] === "]") {
        this.index += 1
        return result
      }
      this.expectCharacter(",")
      this.skipTrivia()
      if (this.source[this.index] === "]") {
        this.index += 1
        return result
      }
    }

    this.fail("unterminated meta array")
  }

  private parsePropertyKey(): string {
    const character = this.source[this.index]
    if (character === "'" || character === '"') {
      return this.parseString()
    }

    if (isDigit(character)) {
      const start = this.index
      while (isDigit(this.source[this.index])) {
        this.index += 1
      }
      return String(Number(this.source.slice(start, this.index)))
    }

    const key = this.readIdentifier()
    if (!key || this.source[this.index] === "[") {
      this.fail(
        "meta object keys must be static identifiers or string/number literals"
      )
    }
    return key
  }

  private parseString(): string {
    const quote = this.source[this.index]
    this.index += 1
    let result = ""

    while (this.index < this.source.length) {
      const character = this.source[this.index]
      this.index += 1
      if (character === quote) {
        return result
      }
      if (character === "\n" || character === "\r") {
        this.fail("meta strings cannot contain an unescaped line break")
      }
      if (character !== "\\") {
        result += character
        continue
      }

      result += this.parseStringEscape()
    }

    this.fail("unterminated meta string")
  }

  private parseStringEscape(): string {
    if (this.index >= this.source.length) {
      this.fail("unterminated meta string")
    }
    const escapeSeq = this.source[this.index] ?? ""
    this.index += 1
    const escapes: Record<string, string> = {
      "'": "'",
      '"': '"',
      "\\": "\\",
      0: "\0",
      b: "\b",
      f: "\f",
      n: "\n",
      r: "\r",
      t: "\t",
      v: "\v"
    }
    if (escapeSeq in escapes) {
      return escapes[escapeSeq] ?? ""
    }
    if (escapeSeq === "\n") {
      return ""
    }
    if (escapeSeq === "\r") {
      if (this.source[this.index] === "\n") {
        this.index += 1
      }
      return ""
    }
    if (escapeSeq === "x") {
      return String.fromCodePoint(this.readHex(2))
    }
    if (escapeSeq === "u") {
      return this.parseUnicodeEscape()
    }
    this.fail(`unsupported escape sequence \\${escapeSeq} in meta string`)
  }

  private parseUnicodeEscape(): string {
    if (this.source[this.index] !== "{") {
      return String.fromCodePoint(this.readHex(4))
    }
    this.index += 1
    const start = this.index
    while (isHexDigit(this.source[this.index])) {
      this.index += 1
    }
    if (this.source[this.index] !== "}" || start === this.index) {
      this.fail("invalid Unicode escape in meta string")
    }
    const codePoint = Number.parseInt(this.source.slice(start, this.index), 16)
    this.index += 1
    if (!Number.isInteger(codePoint) || codePoint > 0x10_ff_ff) {
      this.fail("invalid Unicode escape in meta string")
    }
    return String.fromCodePoint(codePoint)
  }

  private parseNumber(): number {
    const match = NUMBER_LITERAL_PATTERN.exec(this.source.slice(this.index))
    if (!match) {
      this.fail("invalid numeric literal in meta")
    }
    this.index += match[0].length
    const value = Number(match[0])
    if (!Number.isFinite(value)) {
      this.fail("meta numbers must be finite")
    }
    return value
  }

  private validateMeta(value: JSONValue): void {
    if (!isPlainJSONObject(value)) {
      this.fail("meta must be an object literal")
    }
    if (typeof value.name !== "string" || value.name.length === 0) {
      this.fail("meta.name is required and must be a non-empty string")
    }
    if (!isSafePathSegment(value.name)) {
      this.fail(
        "meta.name must contain only letters, numbers, periods, underscores, and hyphens, and must not be . or .."
      )
    }
    if (
      typeof value.description !== "string" ||
      value.description.length === 0
    ) {
      this.fail("meta.description is required and must be a non-empty string")
    }
    if ("whenToUse" in value && typeof value.whenToUse !== "string") {
      this.fail("meta.whenToUse must be a string")
    }
    if ("phases" in value) {
      this.validatePhases(value.phases)
    }
  }

  private validatePhases(phases: JSONValue): void {
    if (!Array.isArray(phases)) {
      this.fail("meta.phases must be an array")
    }
    for (const phase of phases) {
      if (!isPlainJSONObject(phase) || typeof phase.title !== "string") {
        this.fail("each meta.phases entry must have a string title")
      }
      if ("detail" in phase && typeof phase.detail !== "string") {
        this.fail("meta phase detail must be a string")
      }
      if ("model" in phase && typeof phase.model !== "string") {
        this.fail("meta phase model must be a string")
      }
    }
  }

  private readIdentifier(): string {
    const start = this.index
    if (!isIdentifierStart(this.source[this.index])) {
      return ""
    }
    this.index += 1
    while (isIdentifierPart(this.source[this.index])) {
      this.index += 1
    }
    return this.source.slice(start, this.index)
  }

  private canContinueLiteralExpression(): boolean {
    const character = this.source[this.index]
    if (character !== undefined && ".([`+-*/%<>=!&|^?:,".includes(character)) {
      return true
    }
    return CONTINUED_LITERAL_PATTERN.test(this.source.slice(this.index))
  }

  private expectWord(word: string): void {
    this.skipTrivia()
    if (this.readIdentifier() !== word) {
      this.fail(`expected ${word}`)
    }
  }

  private expectCharacter(character: string): void {
    if (this.source[this.index] !== character) {
      this.fail(`expected ${JSON.stringify(character)}`)
    }
    this.index += 1
  }

  private skipTrivia(): boolean {
    let sawLineBreak = false
    while (this.index < this.source.length) {
      const character = this.source[this.index]
      if (character !== undefined && WHITESPACE_PATTERN.test(character)) {
        sawLineBreak ||= character === "\n" || character === "\r"
        this.index += 1
        continue
      }
      if (this.source.startsWith("//", this.index)) {
        this.skipLineComment()
        continue
      }
      if (this.source.startsWith("/*", this.index)) {
        sawLineBreak ||= this.skipBlockComment()
        continue
      }
      break
    }
    return sawLineBreak
  }

  private skipLineComment(): void {
    this.index += 2
    while (
      this.index < this.source.length &&
      this.source[this.index] !== "\n"
    ) {
      this.index += 1
    }
  }

  private skipBlockComment(): boolean {
    this.index += 2
    let sawLineBreak = false
    while (this.index < this.source.length) {
      const character = this.source[this.index]
      sawLineBreak ||= character === "\n" || character === "\r"
      if (this.source.startsWith("*/", this.index)) {
        this.index += 2
        return sawLineBreak
      }
      this.index += 1
    }
    this.fail("unterminated comment in meta")
  }

  private readHex(length: number): number {
    const value = this.source.slice(this.index, this.index + length)
    if (
      value.length !== length ||
      [...value].some((character) => !isHexDigit(character))
    ) {
      this.fail("invalid hexadecimal escape in meta string")
    }
    this.index += length
    return Number.parseInt(value, 16)
  }

  private fail(message: string): never {
    throw new WorkflowLoadError(`${this.fileName}: ${message}`)
  }
}
