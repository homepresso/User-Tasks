/**
 * Inline expression functions for workflow fields.
 * Syntax: {{=FUNCTION_NAME(arg1, arg2, ...)}}
 * Arguments can contain {{variables}} which are resolved first.
 *
 * Inspired by K2 workflow functions — allows building expressions
 * directly in any field without needing separate workflow nodes.
 */

import { assertRegexInput, compileUserRegex } from './safe-regex'
import { isTruthyValue } from './conditions'
import { lookupPerson } from './workflow-people'

export interface FunctionDef {
  name: string
  category: 'text' | 'date' | 'math' | 'logical' | 'conversion' | 'list' | 'regex' | 'data' | 'file'
  description: string
  args: { name: string; type: string; optional?: boolean }[]
  example: string
  returnType: string
}

export const FUNCTION_CATALOG: FunctionDef[] = [
  // ─── Text ───
  { name: 'LEFT', category: 'text', description: 'Get characters from the left of a string', args: [{ name: 'text', type: 'string' }, { name: 'length', type: 'number' }], example: 'LEFT("Example", 2) → "Ex"', returnType: 'string' },
  { name: 'RIGHT', category: 'text', description: 'Get characters from the right of a string', args: [{ name: 'text', type: 'string' }, { name: 'length', type: 'number' }], example: 'RIGHT("Example", 3) → "ple"', returnType: 'string' },
  { name: 'MID', category: 'text', description: 'Get a substring starting at a position', args: [{ name: 'text', type: 'string' }, { name: 'start', type: 'number' }, { name: 'length', type: 'number', optional: true }], example: 'MID("Example", 3, 2) → "am"', returnType: 'string' },
  { name: 'LENGTH', category: 'text', description: 'Get the length of a string', args: [{ name: 'text', type: 'string' }], example: 'LENGTH("Hello") → 5', returnType: 'number' },
  { name: 'UPPER', category: 'text', description: 'Convert to uppercase', args: [{ name: 'text', type: 'string' }], example: 'UPPER("hello") → "HELLO"', returnType: 'string' },
  { name: 'LOWER', category: 'text', description: 'Convert to lowercase', args: [{ name: 'text', type: 'string' }], example: 'LOWER("HELLO") → "hello"', returnType: 'string' },
  { name: 'TRIM', category: 'text', description: 'Remove leading/trailing whitespace', args: [{ name: 'text', type: 'string' }], example: 'TRIM("  hi  ") → "hi"', returnType: 'string' },
  { name: 'REPLACE', category: 'text', description: 'Replace occurrences in a string', args: [{ name: 'text', type: 'string' }, { name: 'find', type: 'string' }, { name: 'replace', type: 'string' }], example: 'REPLACE("hello", "l", "r") → "herro"', returnType: 'string' },
  { name: 'FIND', category: 'text', description: 'Find position of substring (1-based, 0 if not found)', args: [{ name: 'text', type: 'string' }, { name: 'search', type: 'string' }], example: 'FIND("Example", "amp") → 3', returnType: 'number' },
  { name: 'CONTAINS', category: 'text', description: 'Check if string contains a substring', args: [{ name: 'text', type: 'string' }, { name: 'search', type: 'string' }], example: 'CONTAINS("hello", "ell") → true', returnType: 'boolean' },
  { name: 'CONCAT', category: 'text', description: 'Concatenate multiple values', args: [{ name: 'values', type: 'string...' }], example: 'CONCAT("a", " ", "b") → "a b"', returnType: 'string' },
  { name: 'JOIN', category: 'text', description: 'Join a list with a separator', args: [{ name: 'separator', type: 'string' }, { name: 'values', type: 'string...' }], example: 'JOIN(", ", "a", "b") → "a, b"', returnType: 'string' },
  { name: 'SPLIT', category: 'text', description: 'Split text into a list', args: [{ name: 'text', type: 'string' }, { name: 'separator', type: 'string' }], example: 'SPLIT("a;b;c", ";") → ["a","b","c"]', returnType: 'array' },
  { name: 'PAD_LEFT', category: 'text', description: 'Pad string on the left', args: [{ name: 'text', type: 'string' }, { name: 'length', type: 'number' }, { name: 'char', type: 'string', optional: true }], example: 'PAD_LEFT("5", 3, "0") → "005"', returnType: 'string' },
  { name: 'PAD_RIGHT', category: 'text', description: 'Pad string on the right', args: [{ name: 'text', type: 'string' }, { name: 'length', type: 'number' }, { name: 'char', type: 'string', optional: true }], example: 'PAD_RIGHT("5", 3, "0") → "500"', returnType: 'string' },
  { name: 'SUBSTRING_BEFORE', category: 'text', description: 'The text before the first occurrence of a search string ("" when not found)', args: [{ name: 'text', type: 'string' }, { name: 'search', type: 'string' }], example: 'SUBSTRING_BEFORE("ada@example.com", "@") → "ada"', returnType: 'string' },
  { name: 'SUBSTRING_AFTER', category: 'text', description: 'The text after the first occurrence of a search string ("" when not found)', args: [{ name: 'text', type: 'string' }, { name: 'search', type: 'string' }], example: 'SUBSTRING_AFTER("ada@example.com", "@") → "example.com"', returnType: 'string' },
  { name: 'TRANSLATE', category: 'text', description: 'Replace characters one for one: each character of "from" becomes the character at the same position in "to" (removed when "to" is shorter)', args: [{ name: 'text', type: 'string' }, { name: 'from', type: 'string' }, { name: 'to', type: 'string' }], example: 'TRANSLATE("a-b-c", "-", "/") → "a/b/c"', returnType: 'string' },
  { name: 'NORMALIZE_SPACE', category: 'text', description: 'Trim and collapse every run of spaces, tabs and line breaks to one space', args: [{ name: 'text', type: 'string' }], example: 'NORMALIZE_SPACE("  a   b ") → "a b"', returnType: 'string' },
  { name: 'STARTS_WITH', category: 'text', description: 'Whether text starts with a prefix', args: [{ name: 'text', type: 'string' }, { name: 'prefix', type: 'string' }], example: 'STARTS_WITH("INV-0042", "INV-") → true', returnType: 'boolean' },
  { name: 'ENDS_WITH', category: 'text', description: 'Whether text ends with a suffix', args: [{ name: 'text', type: 'string' }, { name: 'suffix', type: 'string' }], example: 'ENDS_WITH("report.pdf", ".pdf") → true', returnType: 'boolean' },
  { name: 'PROPER', category: 'text', description: 'Convert to title case', args: [{ name: 'text', type: 'string' }], example: 'PROPER("hello world") → "Hello World"', returnType: 'string' },
  { name: 'URL_ENCODE', category: 'text', description: 'URL-encode a string', args: [{ name: 'text', type: 'string' }], example: 'URL_ENCODE("a b") → "a%20b"', returnType: 'string' },
  { name: 'URL_DECODE', category: 'text', description: 'URL-decode a string', args: [{ name: 'text', type: 'string' }], example: 'URL_DECODE("a%20b") → "a b"', returnType: 'string' },
  { name: 'SUBSTRING', category: 'text', description: 'Characters from a 0-based start position (the rest when length is omitted)', args: [{ name: 'text', type: 'string' }, { name: 'start', type: 'number' }, { name: 'length', type: 'number', optional: true }], example: 'SUBSTRING("Example", 2, 3) → "amp"', returnType: 'string' },
  { name: 'INSERT', category: 'text', description: 'Insert text at a 0-based position', args: [{ name: 'text', type: 'string' }, { name: 'position', type: 'number' }, { name: 'value', type: 'string' }], example: 'INSERT("ABCD", 2, "-") → "AB-CD"', returnType: 'string' },
  { name: 'REMOVE', category: 'text', description: 'Remove characters from a 0-based position (to the end when count is omitted)', args: [{ name: 'text', type: 'string' }, { name: 'start', type: 'number' }, { name: 'count', type: 'number', optional: true }], example: 'REMOVE("ABCDEF", 1, 2) → "ADEF"', returnType: 'string' },
  { name: 'XML_ENCODE', category: 'text', description: 'Escape & < > " \' for XML / HTML', args: [{ name: 'text', type: 'string' }], example: 'XML_ENCODE("a<b") → "a&lt;b"', returnType: 'string' },
  { name: 'XML_DECODE', category: 'text', description: 'Turn XML / HTML entities back into characters', args: [{ name: 'text', type: 'string' }], example: 'XML_DECODE("a&amp;b") → "a&b"', returnType: 'string' },
  { name: 'HTML_TO_TEXT', category: 'text', description: 'Strip HTML tags (line breaks for <br> and block ends) and decode entities', args: [{ name: 'html', type: 'string' }], example: 'HTML_TO_TEXT("<p>Hi&nbsp;there</p>") → "Hi there"', returnType: 'string' },

  // ─── Date & Time ───
  { name: 'NOW', category: 'date', description: 'Current date and time', args: [], example: 'NOW() → "2024-03-15T14:30:00"', returnType: 'string' },
  { name: 'TODAY', category: 'date', description: 'Current date (midnight)', args: [], example: 'TODAY() → "2024-03-15"', returnType: 'string' },
  { name: 'ADD_DAYS', category: 'date', description: 'Add days to a date', args: [{ name: 'date', type: 'string' }, { name: 'days', type: 'number' }], example: 'ADD_DAYS("2024-01-01", 7) → "2024-01-08"', returnType: 'string' },
  { name: 'ADD_HOURS', category: 'date', description: 'Add hours to a date/time', args: [{ name: 'date', type: 'string' }, { name: 'hours', type: 'number' }], example: 'ADD_HOURS(NOW(), 2)', returnType: 'string' },
  { name: 'ADD_MINUTES', category: 'date', description: 'Add minutes to a date/time', args: [{ name: 'date', type: 'string' }, { name: 'minutes', type: 'number' }], example: 'ADD_MINUTES(NOW(), 30)', returnType: 'string' },
  { name: 'SUBTRACT_DAYS', category: 'date', description: 'Subtract days from a date', args: [{ name: 'date', type: 'string' }, { name: 'days', type: 'number' }], example: 'SUBTRACT_DAYS("2024-01-08", 7) → "2024-01-01"', returnType: 'string' },
  { name: 'DAY_DIFF', category: 'date', description: 'Days between two dates', args: [{ name: 'date1', type: 'string' }, { name: 'date2', type: 'string' }], example: 'DAY_DIFF("2024-01-01", "2024-01-08") → 7', returnType: 'number' },
  { name: 'DATE_DIFF', category: 'date', description: 'Whole units between two dates: minutes, hours, days (default), weeks, months or years (negative when the end is earlier)', args: [{ name: 'start', type: 'string' }, { name: 'end', type: 'string' }, { name: 'unit', type: 'string', optional: true }], example: 'DATE_DIFF("2024-01-01", "2024-03-15", "months") → 2', returnType: 'number' },
  { name: 'ADD_MONTHS', category: 'date', description: 'Add months to a date (clamped to the month\'s last day)', args: [{ name: 'date', type: 'string' }, { name: 'months', type: 'number' }], example: 'ADD_MONTHS("2024-01-31", 1) → "2024-02-29"', returnType: 'string' },
  { name: 'ADD_YEARS', category: 'date', description: 'Add years to a date', args: [{ name: 'date', type: 'string' }, { name: 'years', type: 'number' }], example: 'ADD_YEARS("2024-02-29", 1) → "2025-02-28"', returnType: 'string' },
  { name: 'DAY', category: 'date', description: 'Get day of month', args: [{ name: 'date', type: 'string' }], example: 'DAY("2024-03-15") → 15', returnType: 'number' },
  { name: 'MONTH', category: 'date', description: 'Get month number', args: [{ name: 'date', type: 'string' }], example: 'MONTH("2024-03-15") → 3', returnType: 'number' },
  { name: 'YEAR', category: 'date', description: 'Get year', args: [{ name: 'date', type: 'string' }], example: 'YEAR("2024-03-15") → 2024', returnType: 'number' },
  { name: 'WEEKDAY', category: 'date', description: 'Get day of week name', args: [{ name: 'date', type: 'string' }], example: 'WEEKDAY("2024-03-15") → "Friday"', returnType: 'string' },
  { name: 'FORMAT_DATE', category: 'date', description: 'Format a date (tokens YYYY MM DD D HH hh h mm ss a A, month and weekday names MMMM MMM dddd ddd, zzz = the zone\'s short name; D = day without padding, h / hh = 12-hour clock, a / A = am / AM; text in [brackets] is kept as written), in UTC or in an IANA time zone', args: [{ name: 'date', type: 'string' }, { name: 'format', type: 'string' }, { name: 'time_zone', type: 'string', optional: true }], example: 'FORMAT_DATE(start, "ddd DD MMM HH:mm zzz", timeZone) → "Sat 05 Dec 18:30 MST"', returnType: 'string' },
  { name: 'FROM_LOCAL_TIME', category: 'date', description: 'A wall-clock date and time in an IANA time zone ("2026-12-05 18:30") as an ISO time (UTC)', args: [{ name: 'local', type: 'string' }, { name: 'time_zone', type: 'string' }], example: 'FROM_LOCAL_TIME("2026-12-05 18:30", "America/Denver") → "2026-12-06T01:30:00.000Z"', returnType: 'string' },
  { name: 'START_OF_MONTH', category: 'date', description: 'First day of the month', args: [{ name: 'date', type: 'string' }], example: 'START_OF_MONTH("2024-03-15") → "2024-03-01"', returnType: 'string' },
  { name: 'END_OF_MONTH', category: 'date', description: 'Last day of the month', args: [{ name: 'date', type: 'string' }], example: 'END_OF_MONTH("2024-03-15") → "2024-03-31"', returnType: 'string' },
  { name: 'TOMORROW', category: 'date', description: 'Tomorrow\'s date', args: [], example: 'TOMORROW() → "2024-03-16"', returnType: 'string' },
  { name: 'YESTERDAY', category: 'date', description: 'Yesterday\'s date', args: [], example: 'YESTERDAY() → "2024-03-14"', returnType: 'string' },

  // ─── Math ───
  { name: 'ABS', category: 'math', description: 'Absolute value', args: [{ name: 'number', type: 'number' }], example: 'ABS(-5) → 5', returnType: 'number' },
  { name: 'ROUND', category: 'math', description: 'Round to precision', args: [{ name: 'number', type: 'number' }, { name: 'digits', type: 'number', optional: true }], example: 'ROUND(1.567, 1) → 1.6', returnType: 'number' },
  { name: 'ROUND_UP', category: 'math', description: 'Round up (ceiling)', args: [{ name: 'number', type: 'number' }], example: 'ROUND_UP(1.1) → 2', returnType: 'number' },
  { name: 'ROUND_DOWN', category: 'math', description: 'Round down (floor)', args: [{ name: 'number', type: 'number' }], example: 'ROUND_DOWN(1.9) → 1', returnType: 'number' },
  { name: 'MIN', category: 'math', description: 'Minimum of values (or of one column of a list of rows: MIN(rows, "column"))', args: [{ name: 'values', type: 'number...' }], example: 'MIN(3, 1, 5) → 1', returnType: 'number' },
  { name: 'MAX', category: 'math', description: 'Maximum of values (or of one column of a list of rows: MAX(rows, "column"))', args: [{ name: 'values', type: 'number...' }], example: 'MAX(3, 1, 5) → 5', returnType: 'number' },
  { name: 'AVG', category: 'math', description: 'Average of values (or of one column of a list of rows: AVG(rows, "column"))', args: [{ name: 'values', type: 'number...' }], example: 'AVG(2, 4, 6) → 4', returnType: 'number' },
  { name: 'SUM', category: 'math', description: 'Sum of values (or of one column of a list of rows: SUM(rows, "column"))', args: [{ name: 'values', type: 'number...' }], example: 'SUM(1, 2, 3) → 6', returnType: 'number' },
  { name: 'SUMPRODUCT', category: 'math', description: 'Multiply columns row by row and add the results (an order total: quantity × price on every line)', args: [{ name: 'rows', type: 'array' }, { name: 'columns', type: 'string...' }], example: 'SUMPRODUCT(control.lines.rows, "qty", "price") → 42.5', returnType: 'number' },
  { name: 'SUMIF', category: 'math', description: 'Sum one column over the rows whose field equals a value', args: [{ name: 'rows', type: 'array' }, { name: 'field', type: 'string' }, { name: 'value', type: 'any' }, { name: 'sum_column', type: 'string' }], example: 'SUMIF(control.lines.rows, "status", "open", "amount")', returnType: 'number' },
  { name: 'COUNTIF', category: 'math', description: 'Count the rows whose field equals a value', args: [{ name: 'rows', type: 'array' }, { name: 'field', type: 'string' }, { name: 'value', type: 'any' }], example: 'COUNTIF(control.lines.rows, "status", "open") → 3', returnType: 'number' },
  { name: 'POWER', category: 'math', description: 'Raise to a power', args: [{ name: 'base', type: 'number' }, { name: 'exponent', type: 'number' }], example: 'POWER(2, 3) → 8', returnType: 'number' },
  { name: 'SQRT', category: 'math', description: 'Square root', args: [{ name: 'number', type: 'number' }], example: 'SQRT(9) → 3', returnType: 'number' },
  { name: 'MOD', category: 'math', description: 'Modulo (remainder)', args: [{ name: 'number', type: 'number' }, { name: 'divisor', type: 'number' }], example: 'MOD(10, 3) → 1', returnType: 'number' },
  { name: 'RANDOM', category: 'math', description: 'Random number 0 to max', args: [{ name: 'max', type: 'number' }], example: 'RANDOM(100) → 42', returnType: 'number' },
  { name: 'FORMAT_NUMBER', category: 'math', description: 'Format number with decimals', args: [{ name: 'number', type: 'number' }, { name: 'decimals', type: 'number' }], example: 'FORMAT_NUMBER(1234.5, 2) → "1234.50"', returnType: 'string' },
  { name: 'FORMAT_CURRENCY', category: 'math', description: 'Format a number as money (ISO currency code, default USD; optional locale, default en-US)', args: [{ name: 'value', type: 'number' }, { name: 'currency', type: 'string', optional: true }, { name: 'locale', type: 'string', optional: true }], example: 'FORMAT_CURRENCY(1234.5) → "$1,234.50"', returnType: 'string' },
  { name: 'CEILING', category: 'math', description: 'Round up to a number of decimals (default 0)', args: [{ name: 'value', type: 'number' }, { name: 'decimals', type: 'number', optional: true }], example: 'CEILING(2.341, 2) → 2.35', returnType: 'number' },
  { name: 'FLOOR', category: 'math', description: 'Round down to a number of decimals (default 0)', args: [{ name: 'value', type: 'number' }, { name: 'decimals', type: 'number', optional: true }], example: 'FLOOR(2.349, 2) → 2.34', returnType: 'number' },

  { name: 'NPV', category: 'math', description: 'Net present value of cash flows at a discount rate (a decimal: 0.1 = 10%), like Excel: the first value is discounted one period (add a period-0 investment yourself). Values may be numbers or a list (PLUCK(form.cash_flows, "net")); blanks and text are skipped', args: [{ name: 'rate', type: 'number' }, { name: 'values', type: 'number...' }], example: 'NPV(0.1, -10000, 3000, 4200, 6800) → 1188.44', returnType: 'number' },
  { name: 'IRR', category: 'math', description: 'Internal rate of return of cash flows (period 0 first, usually negative), as a decimal (0.087 = 8.7%), like Excel. Values may be numbers or a list; empty (null) when there is no rate (all flows the same sign)', args: [{ name: 'values', type: 'number...' }], example: 'IRR(-70000, 12000, 15000, 18000, 21000, 26000) → 0.0866', returnType: 'number' },
  // ─── Logical ───
  { name: 'IF', category: 'logical', description: 'If condition then A else B. The condition can be a comparison (status == "open"); "false", "0", "" and missing values are false', args: [{ name: 'condition', type: 'any' }, { name: 'then', type: 'any' }, { name: 'else', type: 'any' }], example: 'IF(amount > 1000, "CFO", "Manager") → "CFO"', returnType: 'any' },
  { name: 'AND', category: 'logical', description: 'True if all values are true', args: [{ name: 'values', type: 'boolean...' }], example: 'AND(true, true) → true', returnType: 'boolean' },
  { name: 'OR', category: 'logical', description: 'True if any value is true', args: [{ name: 'values', type: 'boolean...' }], example: 'OR(true, false) → true', returnType: 'boolean' },
  { name: 'NOT', category: 'logical', description: 'Negate a boolean', args: [{ name: 'value', type: 'boolean' }], example: 'NOT(true) → false', returnType: 'boolean' },
  { name: 'COALESCE', category: 'logical', description: 'First non-empty value', args: [{ name: 'values', type: 'any...' }], example: 'COALESCE("", null, "hi") → "hi"', returnType: 'any' },
  { name: 'IS_EMPTY', category: 'logical', description: 'Check if value is empty/null', args: [{ name: 'value', type: 'any' }], example: 'IS_EMPTY("") → true', returnType: 'boolean' },

  // ─── Conversion ───
  { name: 'TO_STRING', category: 'conversion', description: 'Convert to string', args: [{ name: 'value', type: 'any' }], example: 'TO_STRING(123) → "123"', returnType: 'string' },
  { name: 'TO_NUMBER', category: 'conversion', description: 'Convert to number', args: [{ name: 'value', type: 'any' }], example: 'TO_NUMBER("42") → 42', returnType: 'number' },
  { name: 'TO_BOOLEAN', category: 'conversion', description: 'Convert to boolean', args: [{ name: 'value', type: 'any' }], example: 'TO_BOOLEAN("true") → true', returnType: 'boolean' },
  { name: 'TO_JSON', category: 'conversion', description: 'Convert to JSON string', args: [{ name: 'value', type: 'any' }], example: 'TO_JSON({a:1}) → \'{"a":1}\'', returnType: 'string' },
  { name: 'FROM_JSON', category: 'conversion', description: 'Parse a JSON string', args: [{ name: 'text', type: 'string' }], example: 'FROM_JSON(\'{"a":1}\') → {a:1}', returnType: 'any' },

  // ─── List ───
  { name: 'COUNT', category: 'list', description: 'Count items in a list', args: [{ name: 'list', type: 'array' }], example: 'COUNT([1,2,3]) → 3', returnType: 'number' },
  { name: 'FIRST', category: 'list', description: 'First item in a list', args: [{ name: 'list', type: 'array' }], example: 'FIRST([1,2,3]) → 1', returnType: 'any' },
  { name: 'LAST', category: 'list', description: 'Last item in a list', args: [{ name: 'list', type: 'array' }], example: 'LAST([1,2,3]) → 3', returnType: 'any' },
  { name: 'INDEX', category: 'list', description: 'Get item at index (1-based)', args: [{ name: 'list', type: 'array' }, { name: 'index', type: 'number' }], example: 'INDEX([a,b,c], 2) → "b"', returnType: 'any' },
  { name: 'REVERSE', category: 'list', description: 'Reverse a list', args: [{ name: 'list', type: 'array' }], example: 'REVERSE([1,2,3]) → [3,2,1]', returnType: 'array' },
  { name: 'UNIQUE', category: 'list', description: 'Remove duplicate values', args: [{ name: 'list', type: 'array' }], example: 'UNIQUE([1,2,2,3]) → [1,2,3]', returnType: 'array' },
  { name: 'FLATTEN', category: 'list', description: 'Flatten nested arrays', args: [{ name: 'list', type: 'array' }], example: 'FLATTEN([[1,2],[3]]) → [1,2,3]', returnType: 'array' },
  { name: 'PLUCK', category: 'list', description: 'Extract one field from every item into a list (dotted paths like "address.city" work)', args: [{ name: 'list', type: 'array' }, { name: 'key', type: 'string' }], example: 'SUM(PLUCK(items, "price"))', returnType: 'array' },
  { name: 'FIND_WHERE', category: 'list', description: 'First item whose field equals a value — optionally return one field of it', args: [{ name: 'list', type: 'array' }, { name: 'field', type: 'string' }, { name: 'value', type: 'any' }, { name: 'return_field', type: 'string', optional: true }], example: 'FIND_WHERE(customers, "id", 42, "email") → "ada@example.com"', returnType: 'any' },
  { name: 'FILTER_WHERE', category: 'list', description: 'All items whose field equals a value', args: [{ name: 'list', type: 'array' }, { name: 'field', type: 'string' }, { name: 'value', type: 'any' }], example: 'COUNT(FILTER_WHERE(orders, "status", "open"))', returnType: 'array' },
  { name: 'MAP', category: 'list', description: 'Work out an expression for every row (its columns by name; the row itself as row) — a list of the results, e.g. to SUM', args: [{ name: 'rows', type: 'array' }, { name: 'expression', type: 'string' }], example: 'SUM(MAP(control.lines.rows, "qty * price * (1 - discount)"))', returnType: 'array' },
  { name: 'LIST_ADD', category: 'list', description: 'The list with a value added at the end', args: [{ name: 'list', type: 'array' }, { name: 'value', type: 'any' }], example: 'LIST_ADD(["a"], "b") → ["a","b"]', returnType: 'array' },
  { name: 'LIST_INSERT', category: 'list', description: 'The list with a value inserted at a 1-based position', args: [{ name: 'list', type: 'array' }, { name: 'position', type: 'number' }, { name: 'value', type: 'any' }], example: 'LIST_INSERT(["a","c"], 2, "b") → ["a","b","c"]', returnType: 'array' },
  { name: 'LIST_REMOVE_AT', category: 'list', description: 'The list without the item at a 1-based position', args: [{ name: 'list', type: 'array' }, { name: 'position', type: 'number' }], example: 'LIST_REMOVE_AT(["a","b","c"], 2) → ["a","c"]', returnType: 'array' },
  { name: 'LIST_REMOVE', category: 'list', description: 'The list without every item equal to a value', args: [{ name: 'list', type: 'array' }, { name: 'value', type: 'any' }], example: 'LIST_REMOVE(["a","b","a"], "a") → ["b"]', returnType: 'array' },
  { name: 'LIST_CONTAINS', category: 'list', description: 'Whether the list has an item equal to a value', args: [{ name: 'list', type: 'array' }, { name: 'value', type: 'any' }], example: 'LIST_CONTAINS(["a","b"], "b") → true', returnType: 'boolean' },
  { name: 'LIST_INDEX_OF', category: 'list', description: '1-based position of the first item equal to a value (0 when absent)', args: [{ name: 'list', type: 'array' }, { name: 'value', type: 'any' }], example: 'LIST_INDEX_OF(["a","b"], "b") → 2', returnType: 'number' },
  { name: 'LIST_JOIN', category: 'list', description: 'Join the items of a list with a separator', args: [{ name: 'list', type: 'array' }, { name: 'separator', type: 'string', optional: true }], example: 'LIST_JOIN(["a","b"], "; ") → "a; b"', returnType: 'string' },
  { name: 'LIST_SORT', category: 'list', description: 'The list sorted (asc or desc; numbers numerically, text alphabetically)', args: [{ name: 'list', type: 'array' }, { name: 'direction', type: 'string', optional: true }], example: 'LIST_SORT([3,1,2], "desc") → [3,2,1]', returnType: 'array' },
  { name: 'SLICE', category: 'list', description: 'Part of a list: the items from position `from` to `to` (1 = first, inclusive; `to` left out = to the end; a negative position counts from the end)', args: [{ name: 'list', type: 'array' }, { name: 'from', type: 'number' }, { name: 'to', type: 'number', optional: true }], example: 'SLICE([10,20,30,40], 2, 3) → [20,30]', returnType: 'array' },
  { name: 'CHUNK', category: 'list', description: 'Split a list into lists of at most `size` items, in order — e.g. batches of 500 writes for a Loop step', args: [{ name: 'list', type: 'array' }, { name: 'size', type: 'number' }], example: 'CHUNK([1,2,3,4,5], 2) → [[1,2],[3,4],[5]]', returnType: 'array' },
  { name: 'UNION', category: 'list', description: 'The items of both lists, without duplicates', args: [{ name: 'list1', type: 'array' }, { name: 'list2', type: 'array' }], example: 'UNION(["a","b"], ["b","c"]) → ["a","b","c"]', returnType: 'array' },
  { name: 'INTERSECT', category: 'list', description: 'The items in both lists, without duplicates', args: [{ name: 'list1', type: 'array' }, { name: 'list2', type: 'array' }], example: 'INTERSECT(["a","b"], ["b","c"]) → ["b"]', returnType: 'array' },
  { name: 'EXCEPT', category: 'list', description: 'The items of the first list that are not in the second', args: [{ name: 'list1', type: 'array' }, { name: 'list2', type: 'array' }], example: 'EXCEPT(["a","b"], ["b"]) → ["a"]', returnType: 'array' },

  // ─── Regex ───
  { name: 'REGEX_MATCH', category: 'regex', description: 'Test if text matches a pattern', args: [{ name: 'text', type: 'string' }, { name: 'pattern', type: 'string' }], example: 'REGEX_MATCH("abc123", "\\\\d+") → true', returnType: 'boolean' },
  { name: 'REGEX_EXTRACT', category: 'regex', description: 'Extract first match', args: [{ name: 'text', type: 'string' }, { name: 'pattern', type: 'string' }], example: 'REGEX_EXTRACT("abc123", "\\\\d+") → "123"', returnType: 'string' },
  { name: 'REGEX_REPLACE', category: 'regex', description: 'Replace matches with a string', args: [{ name: 'text', type: 'string' }, { name: 'pattern', type: 'string' }, { name: 'replacement', type: 'string' }], example: 'REGEX_REPLACE("a1b2", "\\\\d", "X") → "aXbX"', returnType: 'string' },

  // ─── Data ───
  { name: 'USER_NAME', category: 'data', description: 'A person’s name from their user id (or a person value), in this workspace. Workflows only; empty when unknown', args: [{ name: 'user_id', type: 'string' }], example: 'USER_NAME(workflow_started_by) → "Maya Patel"', returnType: 'string' },
  { name: 'USER_EMAIL', category: 'data', description: 'A person’s email address from their user id (or a person value), in this workspace. Workflows only; empty when unknown', args: [{ name: 'user_id', type: 'string' }], example: 'USER_EMAIL(workflow_started_by) → "maya.patel@example.com"', returnType: 'string' },
  { name: 'GUID', category: 'data', description: 'Generate a new UUID', args: [], example: 'GUID() → "a1b2c3..."', returnType: 'string' },
  { name: 'BASE64_ENCODE', category: 'data', description: 'Encode string to Base64', args: [{ name: 'text', type: 'string' }], example: 'BASE64_ENCODE("Hello") → "SGVsbG8="', returnType: 'string' },
  { name: 'BASE64_DECODE', category: 'data', description: 'Decode Base64 to string', args: [{ name: 'text', type: 'string' }], example: 'BASE64_DECODE("SGVsbG8=") → "Hello"', returnType: 'string' },

  // ─── File ───
  { name: 'FILE_NAME', category: 'file', description: 'Extract filename from path or URL', args: [{ name: 'path', type: 'string' }], example: 'FILE_NAME("/docs/report.pdf") → "report.pdf"', returnType: 'string' },
  { name: 'FILE_EXT', category: 'file', description: 'Extract file extension', args: [{ name: 'path', type: 'string' }], example: 'FILE_EXT("report.pdf") → "pdf"', returnType: 'string' },
  { name: 'FILE_BASE_NAME', category: 'file', description: 'Filename without extension', args: [{ name: 'path', type: 'string' }], example: 'FILE_BASE_NAME("report.pdf") → "report"', returnType: 'string' },
  { name: 'MIME_TYPE', category: 'file', description: 'Get MIME type from extension', args: [{ name: 'filename', type: 'string' }], example: 'MIME_TYPE("doc.pdf") → "application/pdf"', returnType: 'string' },
  { name: 'FILE_NAMES', category: 'file', description: 'Names of a list of files (an Attachments field), joined', args: [{ name: 'files', type: 'array' }, { name: 'separator', type: 'string', optional: true }], example: 'FILE_NAMES(task_data.receipts) → "a.pdf, b.png"', returnType: 'string' },
  { name: 'FILES_TOTAL_SIZE', category: 'file', description: 'Total size in bytes of a list of files', args: [{ name: 'files', type: 'array' }], example: 'FILE_SIZE_FORMAT(FILES_TOTAL_SIZE(task_data.receipts)) → "2.4 MB"', returnType: 'number' },
  { name: 'FILE_SIZE_FORMAT', category: 'file', description: 'Format bytes to human-readable', args: [{ name: 'bytes', type: 'number' }], example: 'FILE_SIZE_FORMAT(1048576) → "1.0 MB"', returnType: 'string' },
  { name: 'DATA_URI', category: 'file', description: 'Build data URI from base64 + mime', args: [{ name: 'base64', type: 'string' }, { name: 'mimeType', type: 'string' }], example: 'DATA_URI("SGVs...", "text/plain")', returnType: 'string' },
  { name: 'DATA_URI_BASE64', category: 'file', description: 'Extract base64 from a data URI', args: [{ name: 'dataUri', type: 'string' }], example: 'DATA_URI_BASE64("data:text/plain;base64,SGVs...") → "SGVs..."', returnType: 'string' },
  { name: 'DATA_URI_MIME', category: 'file', description: 'Extract MIME type from a data URI', args: [{ name: 'dataUri', type: 'string' }], example: 'DATA_URI_MIME("data:text/plain;base64,...") → "text/plain"', returnType: 'string' },
]

// ─── Category metadata ───
export const FUNCTION_CATEGORIES: { id: string; label: string; icon: string; color: string }[] = [
  { id: 'text', label: 'Text', icon: 'Type', color: '#3B82F6' },
  { id: 'date', label: 'Date & Time', icon: 'Calendar', color: '#8B5CF6' },
  { id: 'math', label: 'Math', icon: 'Calculator', color: '#F59E0B' },
  { id: 'logical', label: 'Logical', icon: 'GitBranch', color: '#22C55E' },
  { id: 'conversion', label: 'Conversion', icon: 'ArrowUpDown', color: '#06B6D4' },
  { id: 'list', label: 'List', icon: 'ListTree', color: '#EC4899' },
  { id: 'regex', label: 'Regex', icon: 'Regex', color: '#EF4444' },
  { id: 'data', label: 'Data', icon: 'Database', color: '#6B7280' },
  { id: 'file', label: 'File', icon: 'Paperclip', color: '#F97316' },
]

// ─── Function evaluator ───

/** Whether the "(" at `open` is balanced by the last character of `expr` (quotes respected). */
function closesAtEnd(expr: string, open: number): boolean {
  let depth = 0
  let quote = ''
  for (let i = open; i < expr.length; i++) {
    const c = expr[i]
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue }
    if (c === '"' || c === "'") quote = c
    else if (c === '(') depth++
    else if (c === ')' && --depth === 0) return i === expr.length - 1
  }
  return false
}

/**
 * Parse a function call string like FUNC_NAME(arg1, arg2, "string arg", ...)
 * and return { name, args[] }
 */
export function parseFunctionCall(expr: string): { name: string; args: string[] } | null {
  const match = expr.match(/^([A-Z_][A-Z0-9_]*)\s*\(([\s\S]*)\)$/)
  if (!match) return null
  // The name's own "(" must close at the very end: `COUNT(a) - COUNT(b)` is an operator
  // expression over two calls, not COUNT with the argument "a) - COUNT(b".
  if (!closesAtEnd(expr, expr.indexOf('('))) return null

  const name = match[1]
  const argsStr = match[2].trim()
  if (!argsStr) return { name, args: [] }

  // Parse args, respecting quoted strings and nested parens
  const args: string[] = []
  let current = ''
  let depth = 0
  let inString = false
  let stringChar = ''

  for (let i = 0; i < argsStr.length; i++) {
    const ch = argsStr[i]
    if (inString) {
      current += ch
      // An escaped character (\" or \\) never ends the string.
      if (ch === '\\' && i + 1 < argsStr.length) { current += argsStr[++i]; continue }
      if (ch === stringChar) inString = false
      continue
    }
    if (ch === '"' || ch === "'") {
      inString = true
      stringChar = ch
      current += ch
      continue
    }
    if (ch === '(' || ch === '[') { depth++; current += ch; continue }
    if (ch === ')' || ch === ']') { depth--; current += ch; continue }
    if (ch === ',' && depth === 0) {
      args.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) args.push(current.trim())

  return { name, args }
}

// ─── Operators: comparison and arithmetic ─────────────────────────────
//
// Semantics (documented on /docs/workflows/expressions):
// - `==` / `!=`: numeric when both sides are numeric (numbers or numeric
//   text), otherwise exact, case-sensitive text; null/missing equals "".
// - `> < >= <=`: numeric when both sides are numeric, otherwise text order;
//   false when either side is null, missing or "".
// - `+`: adds numbers; joins as text when either side is not numeric.
// - `- * / %`: numbers only; a non-numeric operand or division by zero
//   gives null.
// - An operand is a literal ("text", 12.5, true, false, null), a variable
//   name, a FUNCTION(...) call or a parenthesised expression. An unknown
//   snake_case name (contact_phone) with no value is null, as is a whole
//   expression that is one name with no value; other unknown words mean the
//   argument is not an expression and are read as plain text (the
//   pre-existing behaviour), as are unquoted dates and ids such as
//   2026-01-05 or 021-555-1234.

export type FormulaToken =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'id'; v: string }
  | { t: 'call'; v: string }
  | { t: 'op'; v: string }

const OPERATOR_TOKENS = ['==', '!=', '>=', '<=', '>', '<', '+', '-', '*', '/', '%', '(', ')']

/** Tokenise an argument; null when it contains anything an expression cannot. */
export function tokenizeFormula(src: string): FormulaToken[] | null {
  const tokens: FormulaToken[] = []
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') { i++; continue }
    if (ch === '"' || ch === "'") {
      let j = i + 1
      let out = ''
      while (j < src.length && src[j] !== ch) {
        // An escaped quote or backslash is unescaped (so text written with JSON-style
        // escapes reads back exactly); other escapes stay as written: "\\d+" stays a regex.
        if (src[j] === '\\' && (src[j + 1] === '"' || src[j + 1] === "'" || src[j + 1] === '\\')) { out += src[j + 1]; j += 2; continue }
        if (src[j] === '\\' && j + 1 < src.length) { out += src[j] + src[j + 1]; j += 2; continue }
        out += src[j++]
      }
      if (j >= src.length) return null
      tokens.push({ t: 'str', v: out })
      i = j + 1
      continue
    }
    if (/[0-9.]/.test(ch)) {
      const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i))
      if (!m) return null
      tokens.push({ t: 'num', v: Number(m[0]) })
      i += m[0].length
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_]\w*(?:\.\w+|\[\d+\])*/.exec(src.slice(i))!
      let j = i + m[0].length
      let k = j
      while (src[k] === ' ') k++
      if (src[k] === '(' && /^[A-Z_][A-Z0-9_]*$/.test(m[0])) {
        // FUNCTION(...) — capture through the balancing paren.
        let depth = 0
        let quote = ''
        for (; k < src.length; k++) {
          const c = src[k]
          if (quote) { if (c === '\\') k++; else if (c === quote) quote = ''; continue }
          if (c === '"' || c === "'") quote = c
          else if (c === '(') depth++
          else if (c === ')' && --depth === 0) break
        }
        if (depth !== 0 || k >= src.length) return null
        // A member path after the call (FIRST(rows).amount) belongs to the call: evaluateFunction reads it.
        const member = /^(?:\.[A-Za-z_]\w*|\[\d+\])+/.exec(src.slice(k + 1))
        const callEnd = k + 1 + (member ? member[0].length : 0)
        tokens.push({ t: 'call', v: src.slice(i, callEnd) })
        i = callEnd
        continue
      }
      tokens.push({ t: 'id', v: m[0] })
      i = j
      continue
    }
    const op = OPERATOR_TOKENS.find((candidate) => src.startsWith(candidate, i))
    if (!op) return null
    tokens.push({ t: 'op', v: op })
    i += op.length
  }
  return tokens
}

function isNumeric(value: any): boolean {
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'string' || value.trim() === '') return false
  return Number.isFinite(Number(value))
}

function asText(value: any): string {
  if (value == null) return ''
  if (typeof value === 'object') { try { return JSON.stringify(value) } catch { return String(value) } }
  return String(value)
}

/** Compare two operand values with the documented operator semantics. */
export function compareValues(op: string, left: any, right: any): boolean {
  // Ordering against a missing/empty value is false (as Number(NaN) was).
  const blank = (value: any) => value == null || value === ''
  if (op !== '==' && op !== '!=' && (blank(left) || blank(right))) return false
  const numeric = isNumeric(left) && isNumeric(right)
  const l = numeric ? Number(left) : asText(left)
  const r = numeric ? Number(right) : asText(right)
  switch (op) {
    case '==': return l === r
    case '!=': return l !== r
    case '>': return l > r
    case '<': return l < r
    case '>=': return l >= r
    case '<=': return l <= r
    default: return false
  }
}

function arithmetic(op: string, left: any, right: any): any {
  const numeric = isNumeric(left) && isNumeric(right)
  if (op === '+' && !numeric) return asText(left) + asText(right)
  if (!numeric) return null
  const a = Number(left)
  const b = Number(right)
  const result = op === '+' ? a + b : op === '-' ? a - b : op === '*' ? a * b : op === '/' ? a / b : a % b
  return Number.isFinite(result) ? result : null
}

class NotAnExpression extends Error {}

/**
 * Evaluate an operator expression. Throws NotAnExpression when the text is not
 * one (unknown name, dangling operator…) so the caller keeps the legacy reading.
 */
function evaluateOperatorExpression(tokens: FormulaToken[], evalFn: (expr: string) => any, scope?: Record<string, any>): any {
  let pos = 0
  const peek = () => tokens[pos]
  const isOp = (...ops: string[]) => peek()?.t === 'op' && ops.includes(peek()!.v as string)

  const primary = (): any => {
    const token = tokens[pos++]
    if (!token) throw new NotAnExpression()
    if (token.t === 'num' || token.t === 'str') return token.v
    if (token.t === 'call') return evalFn(token.v)
    if (token.t === 'id') {
      if (token.v === 'true') return true
      if (token.v === 'false') return false
      if (token.v === 'null') return null
      if (scope) {
        if (token.v in scope) return scope[token.v]
        const parts = token.v.replace(/\[(\d+)\]/g, '.$1').split('.')
        if (parts[0] in scope) {
          let value: any = scope[parts[0]]
          for (let i = 1; i < parts.length; i++) value = value?.[parts[i]]
          return value
        }
        // A variable name that isn't there (snake_case: never plain text) is empty, not its own name.
        if (isVariableName(token.v) || isMissingRowName(scope, token.v)) return null
      }
      throw new NotAnExpression()
    }
    if (token.v === '(') {
      const value = comparison()
      if (!isOp(')')) throw new NotAnExpression()
      pos++
      return value
    }
    if (token.v === '-' || token.v === '+') {
      const value = primary()
      if (!isNumeric(value)) throw new NotAnExpression()
      return token.v === '-' ? -Number(value) : Number(value)
    }
    throw new NotAnExpression()
  }
  const term = (): any => {
    let left = primary()
    while (isOp('*', '/', '%')) { const op = tokens[pos++].v as string; left = arithmetic(op, left, primary()) }
    return left
  }
  const sum = (): any => {
    let left = term()
    while (isOp('+', '-')) { const op = tokens[pos++].v as string; left = arithmetic(op, left, term()) }
    return left
  }
  const comparison = (): any => {
    const left = sum()
    if (isOp('==', '!=', '>=', '<=', '>', '<')) { const op = tokens[pos++].v as string; return compareValues(op, left, sum()) }
    return left
  }
  const value = comparison()
  if (pos !== tokens.length) throw new NotAnExpression()
  return value
}

/** Unquoted dates, phone numbers and dotted ids (2026-01-05, 021-555-1234, 1.2.3) are text, not arithmetic. */
const DATE_OR_ID = /^\d+(?:[-/.]\d+){2,}$/

/**
 * Try `text` as an operator expression. Returns { value } when it is one,
 * null when it is a single literal/name/call (left to the caller) or not an
 * expression at all.
 */
export function tryOperatorExpression(text: string, evalFn: (expr: string) => any, scope?: Record<string, any>, allowSingle = false): { value: any } | null {
  const trimmed = text.trim()
  if (!trimmed || DATE_OR_ID.test(trimmed)) return null
  const tokens = tokenizeFormula(trimmed)
  if (!tokens?.length) return null
  if (!allowSingle && !tokens.some((token) => token.t === 'op')) return null
  try {
    return { value: evaluateOperatorExpression(tokens, evalFn, scope) }
  } catch (error) {
    if (error instanceof NotAnExpression) return null
    throw error
  }
}

/**
 * Resolve a single argument — strip quotes, parse numbers/booleans,
 * evaluate operators, or recursively evaluate nested function calls.
 */
function resolveArg(arg: string, evalFn: (expr: string) => any, scope?: Record<string, any>): any {
  // A flat scope key wins (keys may contain characters that read as operators).
  if (scope && arg in scope) return scope[arg]
  // Exactly one quoted string. (A starts-and-ends-with-quote check would read
  // '"a" == "b"' as one string.)
  const tokens = /^["']/.test(arg) ? tokenizeFormula(arg) : null
  if (tokens?.length === 1 && tokens[0].t === 'str') return tokens[0].v
  // Comparison / arithmetic: "status == \"open\"", "price * qty", "(a + b) / 2".
  const expression = tryOperatorExpression(arg, evalFn, scope)
  if (expression) return expression.value
  // Quoted string (legacy reading for text the tokenizer rejects)
  if ((arg.startsWith('"') && arg.endsWith('"')) || (arg.startsWith("'") && arg.endsWith("'"))) {
    return arg.slice(1, -1).replace(/\\"/g, '"').replace(/\\'/g, "'")
  }
  // Nested function call
  if (/^[A-Z_][A-Z0-9_]*\s*\(/.test(arg)) {
    return evalFn(arg)
  }
  // Boolean
  if (arg === 'true') return true
  if (arg === 'false') return false
  if (arg === 'null') return null
  // Infix comparison the expression parser could not read (e.g. plain words
  // on one side: "Open orders >= 2"): compare the two sides as values.
  const cmp = arg.match(/^(.+?)\s*(>=|<=|==|!=|>|<)\s*(.+)$/)
  if (cmp) {
    const left = resolveArg(cmp[1].trim(), evalFn, scope)
    const right = resolveArg(cmp[3].trim(), evalFn, scope)
    return compareValues(cmp[2], left, right)
  }
  // Array literal, e.g. COUNT([1,2,3]) — the catalog's own documented form.
  if (arg.startsWith('[') && arg.endsWith(']')) {
    try { return JSON.parse(arg) } catch { /* fall through */ }
  }
  // Bare identifier resolved from scope to its ACTUAL value (arrays/objects kept
  // intact, so COUNT(items) / PLUCK(items,"price") see the real control value).
  // Flat lookup runs first and has no shape gate, so UUID ids and dotted flat
  // keys ('user.email', component uuids with hyphens) resolve too.
  if (scope) {
    if (arg in scope) return scope[arg]
    if (/^[A-Za-z_][\w-]*(\[\d+\])*(\.[\w-]+(\[\d+\])*)*$/.test(arg)) {
      const parts = arg.replace(/\[(\d+)\]/g, '.$1').split('.')
      if (parts[0] in scope) {
        let v: any = scope[parts[0]]
        for (let i = 1; i < parts.length; i++) v = v?.[parts[i]]
        return v
      }
    }
  }
  // Number
  const num = Number(arg)
  if (!isNaN(num) && arg !== '') return num
  // A variable name with no value (snake_case, e.g. contact_phone): empty, not the name itself.
  if (scope && (isVariableName(arg) || isMissingRowName(scope, arg))) return null
  // Plain string (variable reference already resolved)
  return arg
}

/**
 * An unquoted name that can only be a variable: lower-case snake_case with an
 * underscore (`contact_phone`, `irr_step`). An unknown one reads as empty (null)
 * instead of its own text. Single plain words (`open`, `days`) and dotted text
 * (`example.com`) keep the older reading as text, as documented.
 */
export function isVariableName(text: string): boolean {
  return /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(text)
}

/** A field of a row: the flat key first, then a dotted/indexed path (`address.city`, `tags[0]`). */
function readField(row: any, key: string): any {
  if (row == null || typeof row !== 'object') return undefined
  if (key in row) return row[key]
  let value: any = row
  for (const part of key.replace(/\[(\d+)\]/g, '.$1').split('.')) {
    if (!part) continue
    if (value == null) return undefined
    value = value[part]
  }
  return value
}

/** Bounds of the row functions (SUMPRODUCT, SUMIF, COUNTIF, MAP): rows read, MAP nesting, MAP's expression length. */
export const MAP_LIMITS = { rows: 5000, depth: 2, expression: 500 } as const
let mapDepth = 0

function boundedRows(list: any[]): any[] {
  return list.length > MAP_LIMITS.rows ? list.slice(0, MAP_LIMITS.rows) : list
}

/** A cell as a number: numbers, and plain numeric text ("12.50", "1,234.5" with comma thousands); else null. */
function rowNumber(value: any): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value !== 'string') return null
  const s = value.trim()
  if (!/^-?(?:\d{1,3}(?:,\d{3})+|\d+)?(?:\.\d+)?$/.test(s) || s === '' || s === '-') return null
  const n = Number(s.replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}

/** SUM(rows, "column") / AVG / MIN / MAX: a list of rows and one column name → that column's values. */
function columnArgs(args: any[]): any[] {
  if (args.length === 2 && Array.isArray(args[0]) && typeof args[1] === 'string' && args[0].some((row: any) => row !== null && typeof row === 'object' && !Array.isArray(row))) {
    return boundedRows(args[0]).map((row: any) => rowNumber(readField(row, args[1]))).filter((n: number | null) => n !== null)
  }
  return args
}

const ROW_SCOPE = Symbol('rowScope')

/** MAP's scope for one row: its columns by name and `row`, then the outer scope (read-only, not copied). */
function rowScope(row: any, outer?: Record<string, any>): Record<string, any> {
  const own: Record<string, any> = row !== null && typeof row === 'object' && !Array.isArray(row) ? row : {}
  const base = outer ?? {}
  return new Proxy(own, {
    has: (target, key) => key === 'row' || key in target || key in base,
    get: (target, key) => (key === ROW_SCOPE ? true : key === 'row' ? row : key in target ? target[key as string] : base[key as string]),
  })
}

/**
 * Inside a MAP body every unquoted name is a field (or a variable): one the
 * row doesn't have is empty (null), never its own name — so IS_EMPTY(fcmToken)
 * is true for a row without fcmToken. Quote text to use it as text.
 */
function isMissingRowName(scope: Record<string, any> | undefined, text: string): boolean {
  return Boolean(scope && (scope as any)[ROW_SCOPE] === true && /^[A-Za-z_]\w*(?:\.\w+|\[\d+\])*$/.test(text))
}

/** Equality for FIND_WHERE/FILTER_WHERE: 42 matches "42", true matches "true". */
function looseEquals(a: any, b: any): boolean {
  if (a === b) return true
  if (a == null || b == null) return false
  return String(a) === String(b)
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

/** Parse a date safely — returns null if invalid */
function toDate(v: any): Date | null {
  if (v == null || v === '') return null
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v
  // Epoch milliseconds / seconds and Firestore timestamps ({ seconds } / { _seconds }) as well as text.
  if (typeof v === 'number') { const d = new Date(v < 1e11 ? v * 1000 : v); return isNaN(d.getTime()) ? null : d }
  if (typeof v === 'object') {
    const sec = typeof v.seconds === 'number' ? v.seconds : typeof v._seconds === 'number' ? v._seconds : null
    if (sec !== null) return new Date(sec * 1000)
    if (typeof v.$timestamp === 'string') return toDate(v.$timestamp)
    return null
  }
  const d = new Date(String(v))
  return isNaN(d.getTime()) ? null : d
}

/** A valid IANA zone name, else null. */
export function validZone(zone: unknown): string | null {
  if (typeof zone !== 'string' || !zone.trim()) return null
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone.trim() }); return zone.trim() } catch { return null }
}

/** How far a zone's wall clock is ahead of UTC at `at` (ms). */
export function zoneOffsetMs(zone: string, at: Date): number {
  const parts: Record<string, number> = {}
  for (const p of new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(at)) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value)
  }
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour % 24, parts.minute, parts.second) - Math.floor(at.getTime() / 1000) * 1000
}

/** The zone's short name at `at` (MST, NZDT, GMT+13). */
export function zoneAbbreviation(zone: string, at: Date): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'short' }).formatToParts(at).find((p) => p.type === 'timeZoneName')?.value ?? zone
}

/** A wall-clock "YYYY-MM-DD[ T]HH:mm[:ss]" in `zone` → the UTC instant (DST-safe, two passes). */
export function fromLocalTime(local: string, zone: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(local.trim())
  if (!m) return null
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0))
  let guess = wall - zoneOffsetMs(zone, new Date(wall))
  guess = wall - zoneOffsetMs(zone, new Date(guess))
  const d = new Date(guess)
  return isNaN(d.getTime()) ? null : d
}

/** Cash flows for NPV / IRR: numbers and lists of numbers (one level), in order; blanks, text and booleans skipped (as Excel does for references). */
function cashFlows(args: any[]): number[] {
  const out: number[] = []
  for (const a of args.flat()) {
    const n = typeof a === 'number' ? a : typeof a === 'string' ? rowNumber(a) : null
    if (n !== null && Number.isFinite(n)) out.push(n)
  }
  return out.slice(0, MAP_LIMITS.rows)
}

/** Σ value / (1 + rate)^(i + first): `first` = 1 for NPV (Excel), 0 for IRR's period-0 sum. */
function npv(rate: number, flows: number[], first: number): number {
  let total = 0
  for (let i = 0; i < flows.length; i++) total += flows[i] / Math.pow(1 + rate, i + first)
  return total
}

/**
 * IRR: the rate where the period-0 NPV is 0. Newton from 10% (Excel's guess), then
 * — when it does not settle — bisection over the bracket nearest 10% found by
 * scanning -99%…1000%. Null without a sign change (no rate exists).
 */
function irr(flows: number[]): number | null {
  if (flows.length < 2 || !flows.some((v) => v > 0) || !flows.some((v) => v < 0)) return null
  const f = (r: number) => npv(r, flows, 0)
  const df = (r: number) => { let d = 0; for (let t = 1; t < flows.length; t++) d -= t * flows[t] / Math.pow(1 + r, t + 1); return d }
  let r = 0.1
  for (let i = 0; i < 50; i++) {
    const y = f(r)
    const d = df(r)
    if (!Number.isFinite(y) || !Number.isFinite(d) || d === 0) break
    const next = r - y / d
    if (!Number.isFinite(next) || next <= -1) break
    if (Math.abs(next - r) < 1e-12) return next
    r = next
  }
  // Bisection: brackets from a scan, the one nearest the 10% guess first.
  const grid: number[] = []
  for (let x = -0.99; x < 1; x += 0.01) grid.push(x)
  for (let x = 1; x <= 10; x += 0.1) grid.push(x)
  const brackets: Array<[number, number]> = []
  for (let i = 1; i < grid.length; i++) if (Math.sign(f(grid[i - 1])) !== Math.sign(f(grid[i]))) brackets.push([grid[i - 1], grid[i]])
  if (!brackets.length) return null
  brackets.sort((a, b) => Math.abs((a[0] + a[1]) / 2 - 0.1) - Math.abs((b[0] + b[1]) / 2 - 0.1))
  let [lo, hi] = brackets[0]
  for (let i = 0; i < 200 && hi - lo > 1e-13; i++) {
    const mid = (lo + hi) / 2
    if (Math.sign(f(lo)) === Math.sign(f(mid))) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

/** Extract valid numbers from args, filtering out NaN */
function toNums(args: any[]): number[] {
  // Flatten one level so SUM(PLUCK(items,"price")) / AVG([1,2,3]) work as well as
  // the spread form SUM(1, 2, 3).
  return args.flat().map(Number).filter(n => !isNaN(n))
}

/**
 * Evaluate a function expression (after variables have been resolved).
 * Supports nesting: LEFT(UPPER({{name}}), 1)
 */
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' }

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m
    }
    return NAMED_ENTITIES[e.toLowerCase()] ?? m
  })
}

/** A list argument: an array, a JSON array string, a ;-separated string, or one value. */
function asList(v: unknown): unknown[] {
  if (Array.isArray(v)) return v
  if (v === null || v === undefined || v === '') return []
  if (typeof v === 'string') {
    const t = v.trim()
    if (t.startsWith('[')) { try { const j = JSON.parse(t); if (Array.isArray(j)) return j } catch { /* not JSON */ } }
    return t.includes(';') ? t.split(';').map((x) => x.trim()) : [v]
  }
  return [v]
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b)
  return String(a ?? '') === String(b ?? '')
}

function dedupe(list: unknown[]): unknown[] {
  const out: unknown[] = []
  for (const x of list) if (!out.some((y) => sameValue(x, y))) out.push(x)
  return out
}

/**
 * A function call followed by a member path — `FIRST(rows).amount`,
 * `INDEX(list, 2).name`, `SPLIT(x, ",")[0]` — split into the call and the
 * path (dot names and [n] indexes), else null.
 */
export function splitMemberAccess(text: string): { call: string; path: Array<string | number> } | null {
  const head = text.match(/^[A-Z_][A-Z0-9_]*\s*\(/)
  if (!head) return null
  let depth = 0
  let quote: string | null = null
  let end = -1
  for (let i = head[0].length - 1; i < text.length; i++) {
    const c = text[i]
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue }
    if (c === '"' || c === "'") { quote = c; continue }
    if (c === '(') depth++
    else if (c === ')' && --depth === 0) { end = i; break }
  }
  if (end < 0 || end === text.length - 1) return null
  const rest = text.slice(end + 1)
  if (!/^(?:\.[A-Za-z_][A-Za-z0-9_]*|\[\d+\])+$/.test(rest)) return null
  const path: Array<string | number> = []
  for (const m of rest.matchAll(/\.([A-Za-z_][A-Za-z0-9_]*)|\[(\d+)\]/g)) path.push(m[1] !== undefined ? m[1] : Number(m[2]))
  return { call: text.slice(0, end + 1), path }
}

/** Read a member path of a value (own properties only; anything missing → undefined). */
function readMemberPath(value: any, path: ReadonlyArray<string | number>): any {
  let cur = value
  for (const key of path) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined
    if (typeof key === 'string' && !Object.prototype.hasOwnProperty.call(cur, key)) return undefined
    cur = cur[key as keyof typeof cur]
  }
  return cur
}

export function evaluateFunction(expr: string, scope?: Record<string, any>): any {
  // A call's result read further: FIRST(rows).amount (the call is evaluated, then the path read).
  const member = splitMemberAccess(String(expr ?? '').trim())
  if (member) return readMemberPath(evaluateFunction(member.call, scope), member.path) ?? null
  // Tolerate surrounding whitespace — "{{= ADD(x, 1) }}" arrives as " ADD(x, 1) ",
  // and an untrimmed expr fails the FUNC(...) match, leaking the literal text
  // into the output instead of the evaluated result.
  const parsed = parseFunctionCall(String(expr ?? '').trim())
  if (!parsed) {
    // Not a single FUNCTION(...) call: an operator expression such as
    // `{{= price * qty }}` or `{{= status == "open" }}`, else the text as-is.
    const expression = tryOperatorExpression(String(expr ?? ''), (e) => evaluateFunction(e, scope), scope, true)
    if (expression) return expression.value
    // The whole expression is one name with no value (`{{= total_cost }}`, `{{= nope }}`): empty, not the name.
    if (scope && /^[a-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+|\[\d+\])*$/.test(String(expr ?? '').trim())) return null
    return expr
  }

  const { name } = parsed
  // `scope` lets a bare identifier arg resolve to its ACTUAL value (arrays/objects
  // included) — so COUNT(items) / SUM(PLUCK(items,"price")) work against a control.
  const args = parsed.args.map(a => resolveArg(a, (e) => evaluateFunction(e, scope), scope))

  try {
    switch (name) {
      // ─── Text ───
      case 'LEFT': return String(args[0] ?? '').slice(0, Number(args[1]) || 0)
      case 'RIGHT': return String(args[0] ?? '').slice(-(Number(args[1]) || 0))
      case 'MID': {
        const s = String(args[0] ?? '')
        const start = (Number(args[1]) || 1) - 1
        const len = args[2] != null ? Number(args[2]) : undefined
        return len != null ? s.slice(start, start + len) : s.slice(start)
      }
      case 'LENGTH': return String(args[0] ?? '').length
      case 'UPPER': return String(args[0] ?? '').toUpperCase()
      case 'LOWER': return String(args[0] ?? '').toLowerCase()
      case 'TRIM': return String(args[0] ?? '').trim()
      case 'SUBSTRING_BEFORE': { const t = String(args[0] ?? ''); const q = String(args[1] ?? ''); const i = t.indexOf(q); return i < 0 ? '' : t.slice(0, i) }
      case 'SUBSTRING_AFTER': { const t = String(args[0] ?? ''); const q = String(args[1] ?? ''); const i = t.indexOf(q); return i < 0 ? '' : t.slice(i + q.length) }
      case 'TRANSLATE': {
        const from = Array.from(String(args[1] ?? ''))
        const to = Array.from(String(args[2] ?? ''))
        return Array.from(String(args[0] ?? '')).map((ch) => { const i = from.indexOf(ch); return i < 0 ? ch : (to[i] ?? '') }).join('')
      }
      case 'SUBSTRING': { const t = String(args[0] ?? ''); const st = Math.max(0, Number(args[1]) || 0); return args[2] === undefined || args[2] === '' ? t.slice(st) : t.slice(st, st + Math.max(0, Number(args[2]) || 0)) }
      case 'INSERT': { const t = String(args[0] ?? ''); const at = Math.min(Math.max(0, Number(args[1]) || 0), t.length); return t.slice(0, at) + String(args[2] ?? '') + t.slice(at) }
      case 'REMOVE': { const t = String(args[0] ?? ''); const st = Math.max(0, Number(args[1]) || 0); return args[2] === undefined || args[2] === '' ? t.slice(0, st) : t.slice(0, st) + t.slice(st + Math.max(0, Number(args[2]) || 0)) }
      case 'XML_ENCODE': return String(args[0] ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c] as string)
      case 'XML_DECODE': return decodeEntities(String(args[0] ?? ''))
      case 'HTML_TO_TEXT': return decodeEntities(String(args[0] ?? '').replace(/<br\s*\/?>(?!\n)/gi, '\n').replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n').replace(/<[^>]*>/g, '')).replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
      case 'NORMALIZE_SPACE': return String(args[0] ?? '').replace(/\s+/g, ' ').trim()
      case 'STARTS_WITH': return String(args[0] ?? '').startsWith(String(args[1] ?? ''))
      case 'ENDS_WITH': return String(args[0] ?? '').endsWith(String(args[1] ?? ''))
      case 'REPLACE': return String(args[0] ?? '').split(String(args[1] ?? '')).join(String(args[2] ?? ''))
      case 'FIND': { const idx = String(args[0] ?? '').indexOf(String(args[1] ?? '')); return idx >= 0 ? idx + 1 : 0 }
      case 'CONTAINS': return String(args[0] ?? '').includes(String(args[1] ?? ''))
      case 'CONCAT': return args.flat().map(a => String(a ?? '')).join('')
      case 'JOIN': return args.slice(1).flat().map(a => String(a ?? '')).join(String(args[0] ?? ''))
      case 'SPLIT': return String(args[0] ?? '').split(String(args[1] ?? ','))
      case 'PAD_LEFT': return String(args[0] ?? '').padStart(Number(args[1]) || 0, String(args[2] ?? ' '))
      case 'PAD_RIGHT': return String(args[0] ?? '').padEnd(Number(args[1]) || 0, String(args[2] ?? ' '))
      case 'PROPER': return String(args[0] ?? '').replace(/\w\S*/g, t => t.charAt(0).toUpperCase() + t.slice(1).toLowerCase())
      case 'URL_ENCODE': return encodeURIComponent(String(args[0] ?? ''))
      case 'URL_DECODE': return decodeURIComponent(String(args[0] ?? ''))

      // ─── Date & Time ───
      case 'NOW': return new Date().toISOString()
      case 'TODAY': return new Date().toISOString().split('T')[0]
      case 'TOMORROW': { const d = new Date(); d.setDate(d.getDate() + 1); return d.toISOString().split('T')[0] }
      case 'YESTERDAY': { const d = new Date(); d.setDate(d.getDate() - 1); return d.toISOString().split('T')[0] }
      case 'ADD_DAYS': { const d = toDate(args[0]); if (!d) return null; d.setDate(d.getDate() + (Number(args[1]) || 0)); return d.toISOString() }
      case 'ADD_HOURS': { const d = toDate(args[0]); if (!d) return null; d.setHours(d.getHours() + (Number(args[1]) || 0)); return d.toISOString() }
      case 'ADD_MINUTES': { const d = toDate(args[0]); if (!d) return null; d.setMinutes(d.getMinutes() + (Number(args[1]) || 0)); return d.toISOString() }
      case 'SUBTRACT_DAYS': { const d = toDate(args[0]); if (!d) return null; d.setDate(d.getDate() - (Number(args[1]) || 0)); return d.toISOString() }
      case 'DAY_DIFF': { const a = toDate(args[0]); const b = toDate(args[1]); if (!a || !b) return null; return Math.round((b.getTime() - a.getTime()) / 86400000 * 10) / 10 }
      case 'DAY': { const d = toDate(args[0]); return d ? d.getUTCDate() : null }
      case 'MONTH': { const d = toDate(args[0]); return d ? d.getUTCMonth() + 1 : null }
      case 'YEAR': { const d = toDate(args[0]); return d ? d.getUTCFullYear() : null }
      case 'WEEKDAY': { const d = toDate(args[0]); return d ? DAYS[d.getUTCDay()] : null }
      case 'FORMAT_DATE': {
        const at = toDate(args[0])
        if (!at) return null
        // In a time zone: read the wall clock there (the UTC getters below then give its parts).
        const zone = validZone(args[2])
        const d = zone ? new Date(at.getTime() + zoneOffsetMs(zone, at)) : at
        let fmt = String(args[1] ?? 'YYYY-MM-DD')
        // Literal text in [brackets] and the zone name are kept out of the token pass.
        const literals: string[] = []
        const keep = (text: string) => { literals.push(text); return `\u0001${literals.length - 1}\u0001` }
        fmt = fmt.replace(/\[([^\]]*)\]/g, (_m, text: string) => keep(text))
        if (fmt.includes('zzz')) fmt = fmt.replaceAll('zzz', keep(zone ? zoneAbbreviation(zone, at) : 'UTC'))
        const hours = d.getUTCHours()
        // Use placeholder-based replacement to avoid token conflicts (e.g. MM vs mm)
        // Use UTC methods for consistency with date-only strings
        const tokens: [string, string][] = [
          ['MMMM', MONTH_NAMES[d.getUTCMonth()]],
          ['MMM', MONTH_NAMES[d.getUTCMonth()].slice(0, 3)],
          ['dddd', WEEKDAY_NAMES[d.getUTCDay()]],
          ['ddd', WEEKDAY_NAMES[d.getUTCDay()].slice(0, 3)],
          ['YYYY', String(d.getUTCFullYear())],
          ['MM', String(d.getUTCMonth() + 1).padStart(2, '0')],
          ['DD', String(d.getUTCDate()).padStart(2, '0')],
          ['HH', String(hours).padStart(2, '0')],
          ['hh', String(hours % 12 || 12).padStart(2, '0')],
          ['mm', String(d.getUTCMinutes()).padStart(2, '0')],
          ['ss', String(d.getUTCSeconds()).padStart(2, '0')],
          // Single-letter tokens last: D (day, no padding), h (12-hour, no padding), a / A (am / AM).
          ['D', String(d.getUTCDate())],
          ['h', String(hours % 12 || 12)],
          ['a', hours < 12 ? 'am' : 'pm'],
          ['A', hours < 12 ? 'AM' : 'PM'],
        ]
        // Replace longest tokens first, use unique placeholders to avoid conflicts.
        // replaceAll so a token repeated in the format string works everywhere.
        const placeholders: [string, string][] = []
        tokens.forEach(([tok, val], i) => {
          const ph = `\x00${i}\x00`
          fmt = fmt.replaceAll(tok, ph)
          placeholders.push([ph, val])
        })
        placeholders.forEach(([ph, val]) => { fmt = fmt.replaceAll(ph, val) })
        return fmt.replace(/\u0001(\d+)\u0001/g, (_m, i: string) => literals[Number(i)] ?? '')
      }
      case 'FROM_LOCAL_TIME': {
        const zone = validZone(args[1])
        if (!zone || args[0] == null || args[0] === '') return null
        const d = fromLocalTime(String(args[0]), zone)
        return d ? d.toISOString() : null
      }
      case 'DATE_DIFF': {
        const a = toDate(args[0]), b = toDate(args[1])
        if (!a || !b) return null
        const unit = String(args[2] ?? 'days').toLowerCase()
        const ms = b.getTime() - a.getTime()
        if (/^month/.test(unit) || /^year/.test(unit)) {
          let months = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth())
          const partial = ms >= 0 ? (b.getUTCDate() < a.getUTCDate() ? 1 : 0) : (b.getUTCDate() > a.getUTCDate() ? -1 : 0)
          months -= partial
          return /^year/.test(unit) ? Math.trunc(months / 12) : months
        }
        const per = /^min/.test(unit) ? 60_000 : /^hour/.test(unit) ? 3_600_000 : /^week/.test(unit) ? 604_800_000 : 86_400_000
        return Math.trunc(ms / per)
      }
      case 'ADD_MONTHS': case 'ADD_YEARS': {
        const d = toDate(args[0]); if (!d) return null
        const add = (Number(args[1]) || 0) * (name === 'ADD_YEARS' ? 12 : 1)
        const y = d.getUTCFullYear(), m = d.getUTCMonth() + add
        const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate()
        const out = new Date(Date.UTC(y, m, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()))
        return /T/.test(String(args[0])) ? out.toISOString() : out.toISOString().split('T')[0]
      }
      case 'START_OF_MONTH': { const d = toDate(args[0]); if (!d) return null; return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString().split('T')[0] }
      case 'END_OF_MONTH': { const d = toDate(args[0]); if (!d) return null; return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().split('T')[0] }

      // ─── Math ───
      // Basic arithmetic — the names people reach for first (the date variants
      // ADD_DAYS etc. already existed, but plain ADD/MULTIPLY did not, so
      // expressions like ADD(index, 1) silently passed through unevaluated).
      case 'ADD': return toNums(args).reduce((a, b) => a + b, 0)
      case 'SUBTRACT': return (Number(args[0]) || 0) - (Number(args[1]) || 0)
      case 'MULTIPLY': return toNums(args).reduce((a, b) => a * b, 1)
      case 'DIVIDE': { const divisor = Number(args[1]); return divisor ? (Number(args[0]) || 0) / divisor : null }
      case 'ABS': return Math.abs(Number(args[0]) || 0)
      case 'ROUND': return Number((Number(args[0]) || 0).toFixed(Number(args[1]) ?? 0))
      case 'ROUND_UP': return Math.ceil(Number(args[0]) || 0)
      case 'ROUND_DOWN': return Math.floor(Number(args[0]) || 0)
      case 'MIN': { const nums = toNums(columnArgs(args)); return nums.length ? Math.min(...nums) : 0 }
      case 'MAX': { const nums = toNums(columnArgs(args)); return nums.length ? Math.max(...nums) : 0 }
      case 'AVG': { const nums = toNums(columnArgs(args)); return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : 0 }
      case 'SUM': return toNums(columnArgs(args)).reduce((a, b) => a + b, 0)
      // Row aggregates (form Labels over a Data table's rows; any list of objects).
      case 'SUMPRODUCT': {
        if (!Array.isArray(args[0])) return 0
        const columns = args.slice(1).map((c) => String(c ?? '')).filter(Boolean)
        if (!columns.length) return 0
        let total = 0
        for (const row of boundedRows(args[0])) {
          let product = 1
          for (const c of columns) { const n = rowNumber(readField(row, c)); product *= n ?? 0 }
          total += product
        }
        return Number.isFinite(total) ? total : null
      }
      case 'SUMIF': {
        if (!Array.isArray(args[0])) return 0
        const field = String(args[1] ?? '')
        const column = String(args[3] ?? args[1] ?? '')
        return boundedRows(args[0]).filter((row: any) => looseEquals(readField(row, field), args[2])).reduce((sum: number, row: any) => sum + (rowNumber(readField(row, column)) ?? 0), 0)
      }
      case 'COUNTIF': {
        if (!Array.isArray(args[0])) return 0
        const field = String(args[1] ?? '')
        return boundedRows(args[0]).filter((row: any) => looseEquals(readField(row, field), args[2])).length
      }
      case 'POWER': return Math.pow(Number(args[0]) || 0, Number(args[1]) || 0)
      case 'NPV': { const rate = Number(args[0]); return Number.isFinite(rate) && rate > -1 ? npv(rate, cashFlows(args.slice(1)), 1) : null }
      case 'IRR': return irr(cashFlows(args))
      case 'SQRT': return Math.sqrt(Number(args[0]) || 0)
      case 'MOD': return (Number(args[0]) || 0) % (Number(args[1]) || 1)
      case 'RANDOM': return Math.floor(Math.random() * (Number(args[0]) || 100))
      case 'FORMAT_CURRENCY': {
        const currency = String(args[1] || 'USD').toUpperCase()
        try { return new Intl.NumberFormat(String(args[2] || 'en-US'), { style: 'currency', currency }).format(Number(args[0]) || 0) } catch { return `${currency} ${(Number(args[0]) || 0).toFixed(2)}` }
      }
      case 'CEILING': { const f = 10 ** (Number(args[1]) || 0); return Math.ceil((Number(args[0]) || 0) * f - 1e-9) / f }
      case 'FLOOR': { const f = 10 ** (Number(args[1]) || 0); return Math.floor((Number(args[0]) || 0) * f + 1e-9) / f }
      case 'FORMAT_NUMBER': return (Number(args[0]) || 0).toFixed(Number(args[1]) ?? 2)

      // ─── Logical ───
      // Boolean context: false, 0, "", "false", "0", "no", "off", "null",
      // null and missing are false (lib/conditions.ts isTruthyValue).
      case 'IF': return isTruthyValue(args[0]) ? args[1] : args[2]
      case 'AND': return args.every(isTruthyValue)
      case 'OR': return args.some(isTruthyValue)
      case 'NOT': return !isTruthyValue(args[0])
      case 'GT': return Number(args[0]) > Number(args[1])
      case 'GTE': return Number(args[0]) >= Number(args[1])
      case 'LT': return Number(args[0]) < Number(args[1])
      case 'LTE': return Number(args[0]) <= Number(args[1])
      case 'EQ': return String(args[0]) === String(args[1])
      case 'NEQ': return String(args[0]) !== String(args[1])
      case 'COALESCE': return args.find(a => a != null && a !== '') ?? null
      case 'IS_EMPTY': return args[0] == null || args[0] === '' || (Array.isArray(args[0]) && args[0].length === 0)

      // ─── Conversion ───
      case 'TO_STRING': return String(args[0] ?? '')
      case 'TO_NUMBER': return Number(args[0]) || 0
      case 'TO_BOOLEAN': return args[0] === true || args[0] === 'true' || args[0] === '1' || args[0] === 1
      case 'TO_JSON': return JSON.stringify(args[0])
      case 'FROM_JSON': {
        try { return JSON.parse(String(args[0])) } catch { return null }
      }

      // ─── List ───
      case 'COUNT': return Array.isArray(args[0]) ? args[0].length : 0
      case 'FIRST': return Array.isArray(args[0]) ? args[0][0] : null
      case 'LAST': return Array.isArray(args[0]) ? args[0][args[0].length - 1] : null
      case 'INDEX': return Array.isArray(args[0]) ? args[0][(Number(args[1]) || 1) - 1] : null
      case 'REVERSE': return Array.isArray(args[0]) ? [...args[0]].reverse() : []
      case 'UNIQUE': return Array.isArray(args[0]) ? [...new Set(args[0])] : []
      case 'LIST_ADD': return [...asList(args[0]), args[1]]
      case 'LIST_INSERT': { const l = [...asList(args[0])]; const at = Math.min(Math.max(1, Number(args[1]) || 1), l.length + 1); l.splice(at - 1, 0, args[2]); return l }
      case 'LIST_REMOVE_AT': { const l = [...asList(args[0])]; const at = Number(args[1]) || 0; if (at >= 1 && at <= l.length) l.splice(at - 1, 1); return l }
      case 'LIST_REMOVE': return asList(args[0]).filter((x) => !sameValue(x, args[1]))
      case 'LIST_CONTAINS': return asList(args[0]).some((x) => sameValue(x, args[1]))
      case 'LIST_INDEX_OF': return asList(args[0]).findIndex((x) => sameValue(x, args[1])) + 1
      case 'LIST_JOIN': return asList(args[0]).map((x) => (x !== null && typeof x === 'object' ? JSON.stringify(x) : String(x ?? ''))).join(args[1] === undefined ? ', ' : String(args[1]))
      case 'LIST_SORT': {
        const l = [...asList(args[0])]
        const numeric = l.every((x) => x !== '' && x !== null && Number.isFinite(Number(x)))
        l.sort((a, b) => (numeric ? Number(a) - Number(b) : String(a ?? '').localeCompare(String(b ?? ''))))
        return /^desc/i.test(String(args[1] ?? '')) ? l.reverse() : l
      }
      case 'SLICE': {
        const l = asList(args[0])
        const pos = (v: unknown, dflt: number) => { const n = Math.trunc(Number(v)); return v === undefined || v === null || v === '' || !Number.isFinite(n) ? dflt : n < 0 ? l.length + n + 1 : n }
        const from = Math.max(1, pos(args[1], 1))
        const to = Math.min(l.length, pos(args[2], l.length))
        return to < from ? [] : l.slice(from - 1, to)
      }
      case 'CHUNK': {
        const l = asList(args[0])
        const size = Math.trunc(Number(args[1]))
        if (!Number.isFinite(size) || size < 1) return null
        const out: any[][] = []
        for (let i = 0; i < l.length; i += size) out.push(l.slice(i, i + size))
        return out
      }
      case 'UNION': return dedupe([...asList(args[0]), ...asList(args[1])])
      case 'INTERSECT': { const b = asList(args[1]); return dedupe(asList(args[0]).filter((x) => b.some((y) => sameValue(x, y)))) }
      case 'EXCEPT': { const b = asList(args[1]); return asList(args[0]).filter((x) => !b.some((y) => sameValue(x, y))) }
      case 'FLATTEN': return Array.isArray(args[0]) ? args[0].flat(Infinity) : []
      // PLUCK(list, "key") — extract one column from a list of row objects into an array.
      case 'PLUCK': return Array.isArray(args[0]) ? args[0].map((row: any) => readField(row, String(args[1] ?? ''))) : []
      case 'FIND_WHERE': {
        if (!Array.isArray(args[0])) return null
        const field = String(args[1] ?? '')
        const found = args[0].find((row: any) => looseEquals(readField(row, field), args[2]))
        if (found === undefined) return null
        return args[3] !== undefined && args[3] !== '' ? readField(found, String(args[3])) ?? null : found
      }
      case 'FILTER_WHERE': {
        if (!Array.isArray(args[0])) return []
        const field = String(args[1] ?? '')
        return args[0].filter((row: any) => looseEquals(readField(row, field), args[2]))
      }
      // MAP(rows, "qty * price"): the expression once per row — the row's columns by name, the row as `row`.
      case 'MAP': {
        if (!Array.isArray(args[0])) return []
        const body = String(args[1] ?? '').trim()
        if (!body || body.length > MAP_LIMITS.expression || mapDepth >= MAP_LIMITS.depth) return []
        mapDepth++
        try {
          return boundedRows(args[0]).map((row: any) => {
            const value = evaluateFunction(body, rowScope(row, scope))
            // An expression that didn't evaluate comes back as its own text: no value for that row.
            return value === body ? null : value
          })
        } finally {
          mapDepth--
        }
      }

      // ─── Regex ───
      // User patterns go through the ReDoS guard (lib/safe-regex.ts): an unsafe
      // or over-long pattern/input behaves like an invalid pattern here.
      case 'REGEX_MATCH': try { return compileUserRegex(String(args[1])).test(assertRegexInput(String(args[0]))) } catch { return false }
      case 'REGEX_EXTRACT': try { return assertRegexInput(String(args[0])).match(compileUserRegex(String(args[1])))?.[0] ?? '' } catch { return '' }
      case 'REGEX_REPLACE': try { return assertRegexInput(String(args[0])).replace(compileUserRegex(String(args[1]), 'g'), String(args[2] ?? '')) } catch { return String(args[0]) }

      // ─── Data ───
      case 'GUID': return crypto.randomUUID()
      case 'USER_NAME': case 'USER_EMAIL': {
        // The workspace's people, loaded by the engine for steps that use these functions (lib/workflow-people.ts).
        const person = lookupPerson(scope, args[0])
        if (!person) return ''
        return name === 'USER_EMAIL' ? person.email ?? '' : person.name || person.email || ''
      }
      case 'BASE64_ENCODE': return typeof btoa === 'function' ? btoa(String(args[0] ?? '')) : Buffer.from(String(args[0] ?? '')).toString('base64')
      case 'BASE64_DECODE': return typeof atob === 'function' ? atob(String(args[0] ?? '')) : Buffer.from(String(args[0] ?? ''), 'base64').toString()

      // ─── File ───
      case 'FILE_NAME': {
        const p = String(args[0] ?? '')
        try { return new URL(p).pathname.split('/').pop() ?? p } catch { return p.split('/').pop() ?? p }
      }
      case 'FILE_EXT': {
        const name = String(args[0] ?? '').split('/').pop() ?? ''
        const dot = name.lastIndexOf('.')
        return dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
      }
      case 'FILE_BASE_NAME': {
        const name = String(args[0] ?? '').split('/').pop() ?? ''
        const dot = name.lastIndexOf('.')
        return dot >= 0 ? name.slice(0, dot) : name
      }
      case 'MIME_TYPE': {
        const ext = (String(args[0] ?? '').split('.').pop() ?? '').toLowerCase()
        const mimes: Record<string, string> = {
          pdf: 'application/pdf', json: 'application/json', xml: 'application/xml', zip: 'application/zip',
          csv: 'text/csv', txt: 'text/plain', html: 'text/html', css: 'text/css', js: 'application/javascript',
          png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp',
          mp4: 'video/mp4', mp3: 'audio/mpeg', wav: 'audio/wav',
          doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        }
        return mimes[ext] ?? 'application/octet-stream'
      }
      // An Attachments field's list of file objects (or one file).
      case 'FILE_NAMES': {
        const list = Array.isArray(args[0]) ? args[0] : args[0] && typeof args[0] === 'object' ? [args[0]] : []
        return list.map((f: any) => (f && typeof f === 'object' ? String(f.name ?? '') : String(f ?? ''))).filter(Boolean).join(args[1] === undefined ? ', ' : String(args[1]))
      }
      case 'FILES_TOTAL_SIZE': {
        const list = Array.isArray(args[0]) ? args[0] : args[0] && typeof args[0] === 'object' ? [args[0]] : []
        return list.reduce((sum: number, f: any) => sum + (Number(f?.size) || 0), 0)
      }
      case 'FILE_SIZE_FORMAT': {
        const bytes = Number(args[0]) || 0
        if (bytes < 1024) return `${bytes} B`
        if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`
        if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(1)} MB`
        return `${(bytes / 1073741824).toFixed(1)} GB`
      }
      case 'DATA_URI': return `data:${String(args[1] ?? 'application/octet-stream')};base64,${String(args[0] ?? '')}`
      case 'DATA_URI_BASE64': {
        const uri = String(args[0] ?? '')
        const idx = uri.indexOf(',')
        return idx >= 0 ? uri.slice(idx + 1) : ''
      }
      case 'DATA_URI_MIME': {
        const uri = String(args[0] ?? '')
        const m = uri.match(/^data:([^;,]+)/)
        return m?.[1] ?? ''
      }

      default: return expr
    }
  } catch {
    return expr
  }
}
