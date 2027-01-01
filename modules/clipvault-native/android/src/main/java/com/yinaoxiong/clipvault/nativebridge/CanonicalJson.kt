package com.yinaoxiong.clipvault.nativebridge

/**
 * Deterministic RFC 8259 JSON encoder/parser that NEVER escapes '/' as '\/'.
 * Using org.json.JSONObject.toString() escapes '/', which breaks SHA-256 item IDs
 * and blob hashes for URLs and data:image/...;base64,... payloads compared to JS JSON.stringify.
 */
sealed class JsonVal {
  object Null : JsonVal()
  data class Bool(val value: Boolean) : JsonVal()
  data class IntNum(val value: Long) : JsonVal()
  data class DoubleNum(val value: Double) : JsonVal()
  data class Str(val value: String) : JsonVal()
  data class Arr(val items: List<JsonVal>) : JsonVal()
  data class Obj(val entries: LinkedHashMap<String, JsonVal>) : JsonVal() {
    operator fun get(key: String): JsonVal? = entries[key]
    fun str(key: String): String? = (entries[key] as? Str)?.value
    fun long(key: String): Long? = (entries[key] as? IntNum)?.value
    fun bool(key: String): Boolean? = (entries[key] as? Bool)?.value
    fun obj(key: String): Obj? = entries[key] as? Obj
    fun arr(key: String): Arr? = entries[key] as? Arr
  }
}

object CanonicalJson {
  fun obj(vararg pairs: Pair<String, JsonVal?>): JsonVal.Obj {
    val map = LinkedHashMap<String, JsonVal>()
    for ((k, v) in pairs) {
      if (v != null) map[k] = v
    }
    return JsonVal.Obj(map)
  }

  fun arr(items: List<JsonVal>): JsonVal.Arr = JsonVal.Arr(items)
  fun str(v: String): JsonVal.Str = JsonVal.Str(v)
  fun num(v: Long): JsonVal.IntNum = JsonVal.IntNum(v)
  fun num(v: Int): JsonVal.IntNum = JsonVal.IntNum(v.toLong())
  fun bool(v: Boolean): JsonVal.Bool = JsonVal.Bool(v)

  fun encode(value: JsonVal): String {
    val sb = StringBuilder(256)
    writeValue(sb, value)
    return sb.toString()
  }

  fun encodeUtf8(value: JsonVal): ByteArray = encode(value).toByteArray(Charsets.UTF_8)

  private fun writeValue(sb: StringBuilder, value: JsonVal) {
    when (value) {
      is JsonVal.Null -> sb.append("null")
      is JsonVal.Bool -> sb.append(if (value.value) "true" else "false")
      is JsonVal.IntNum -> sb.append(value.value)
      is JsonVal.DoubleNum -> {
        require(value.value.isFinite()) { "Non-finite JSON number" }
        sb.append(value.value)
      }
      is JsonVal.Str -> writeString(sb, value.value)
      is JsonVal.Arr -> {
        sb.append('[')
        value.items.forEachIndexed { idx, item ->
          if (idx > 0) sb.append(',')
          writeValue(sb, item)
        }
        sb.append(']')
      }
      is JsonVal.Obj -> {
        sb.append('{')
        var first = true
        for ((k, v) in value.entries) {
          if (!first) sb.append(',')
          first = false
          writeString(sb, k)
          sb.append(':')
          writeValue(sb, v)
        }
        sb.append('}')
      }
    }
  }

  private fun writeString(sb: StringBuilder, s: String) {
    sb.append('"')
    for (i in s.indices) {
      when (val ch = s[i]) {
        '"' -> sb.append("\\\"")
        '\\' -> sb.append("\\\\")
        '\b' -> sb.append("\\b")
        '\u000C' -> sb.append("\\f")
        '\n' -> sb.append("\\n")
        '\r' -> sb.append("\\r")
        '\t' -> sb.append("\\t")
        else -> {
          if (ch.code < 0x20) {
            sb.append(String.format("\\u%04x", ch.code))
          } else {
            // Deliberately do NOT escape '/' so hashes match JS JSON.stringify byte-for-byte.
            sb.append(ch)
          }
        }
      }
    }
    sb.append('"')
  }

  fun parse(text: String): JsonVal {
    val parser = Parser(text)
    val value = parser.parseValue()
    parser.skipWhitespace()
    if (parser.pos != text.length) {
      throw IllegalArgumentException("Unexpected trailing JSON content at index ${parser.pos}")
    }
    return value
  }

  fun parseObject(text: String): JsonVal.Obj {
    return parse(text) as? JsonVal.Obj
      ?: throw IllegalArgumentException("Expected JSON object")
  }

  private class Parser(private val s: String) {
    var pos = 0

    fun skipWhitespace() {
      while (pos < s.length) {
        when (s[pos]) {
          ' ', '\t', '\r', '\n' -> pos++
          else -> return
        }
      }
    }

    fun parseValue(): JsonVal {
      skipWhitespace()
      if (pos >= s.length) throw IllegalArgumentException("Unexpected end of JSON")
      return when (s[pos]) {
        '{' -> parseObj()
        '[' -> parseArr()
        '"' -> JsonVal.Str(parseStr())
        't' -> expectLiteral("true", JsonVal.Bool(true))
        'f' -> expectLiteral("false", JsonVal.Bool(false))
        'n' -> expectLiteral("null", JsonVal.Null)
        '-', in '0'..'9' -> parseNum()
        else -> throw IllegalArgumentException("Unexpected JSON char '${s[pos]}' at $pos")
      }
    }

    private fun expectLiteral(lit: String, value: JsonVal): JsonVal {
      if (!s.startsWith(lit, pos)) {
        throw IllegalArgumentException("Expected '$lit' at $pos")
      }
      pos += lit.length
      return value
    }

    private fun parseObj(): JsonVal.Obj {
      pos++ // '{'
      val map = LinkedHashMap<String, JsonVal>()
      skipWhitespace()
      if (pos < s.length && s[pos] == '}') {
        pos++
        return JsonVal.Obj(map)
      }
      while (true) {
        skipWhitespace()
        if (pos >= s.length || s[pos] != '"') {
          throw IllegalArgumentException("Expected object key string at $pos")
        }
        val key = parseStr()
        skipWhitespace()
        if (pos >= s.length || s[pos] != ':') {
          throw IllegalArgumentException("Expected ':' at $pos")
        }
        pos++
        val value = parseValue()
        map[key] = value
        skipWhitespace()
        if (pos >= s.length) throw IllegalArgumentException("Unterminated JSON object")
        when (s[pos]) {
          ',' -> pos++
          '}' -> {
            pos++
            return JsonVal.Obj(map)
          }
          else -> throw IllegalArgumentException("Expected ',' or '}' at $pos")
        }
      }
    }

    private fun parseArr(): JsonVal.Arr {
      pos++ // '['
      val list = ArrayList<JsonVal>()
      skipWhitespace()
      if (pos < s.length && s[pos] == ']') {
        pos++
        return JsonVal.Arr(list)
      }
      while (true) {
        list.add(parseValue())
        skipWhitespace()
        if (pos >= s.length) throw IllegalArgumentException("Unterminated JSON array")
        when (s[pos]) {
          ',' -> pos++
          ']' -> {
            pos++
            return JsonVal.Arr(list)
          }
          else -> throw IllegalArgumentException("Expected ',' or ']' at $pos")
        }
      }
    }

    private fun parseStr(): String {
      pos++ // '"'
      val sb = StringBuilder()
      while (pos < s.length) {
        val ch = s[pos++]
        when (ch) {
          '"' -> return sb.toString()
          '\\' -> {
            if (pos >= s.length) throw IllegalArgumentException("Unterminated escape in JSON string")
            when (val esc = s[pos++]) {
              '"' -> sb.append('"')
              '\\' -> sb.append('\\')
              '/' -> sb.append('/')
              'b' -> sb.append('\b')
              'f' -> sb.append('\u000C')
              'n' -> sb.append('\n')
              'r' -> sb.append('\r')
              't' -> sb.append('\t')
              'u' -> {
                if (pos + 4 > s.length) throw IllegalArgumentException("Truncated \\u escape at $pos")
                val code = s.substring(pos, pos + 4).toInt(16)
                pos += 4
                sb.append(code.toChar())
              }
              else -> throw IllegalArgumentException("Invalid JSON escape '\\$esc'")
            }
          }
          else -> {
            if (ch.code < 0x20) throw IllegalArgumentException("Unescaped control char in JSON string")
            sb.append(ch)
          }
        }
      }
      throw IllegalArgumentException("Unterminated JSON string")
    }

    private fun parseNum(): JsonVal {
      val start = pos
      if (s[pos] == '-') pos++
      var isFloat = false
      if (pos >= s.length) throw IllegalArgumentException("Invalid JSON number at $start")
      if (s[pos] == '0') {
        pos++
      } else if (s[pos] in '1'..'9') {
        while (pos < s.length && s[pos] in '0'..'9') pos++
      } else {
        throw IllegalArgumentException("Invalid JSON number at $start")
      }
      if (pos < s.length && s[pos] == '.') {
        isFloat = true
        pos++
        val fracStart = pos
        while (pos < s.length && s[pos] in '0'..'9') pos++
        if (pos == fracStart) throw IllegalArgumentException("Invalid JSON fraction at $start")
      }
      if (pos < s.length && (s[pos] == 'e' || s[pos] == 'E')) {
        isFloat = true
        pos++
        if (pos < s.length && (s[pos] == '+' || s[pos] == '-')) pos++
        val expStart = pos
        while (pos < s.length && s[pos] in '0'..'9') pos++
        if (pos == expStart) throw IllegalArgumentException("Invalid JSON exponent at $start")
      }
      val slice = s.substring(start, pos)
      return if (isFloat) {
        JsonVal.DoubleNum(slice.toDouble())
      } else {
        slice.toLongOrNull()?.let { JsonVal.IntNum(it) } ?: JsonVal.DoubleNum(slice.toDouble())
      }
    }
  }
}
