import { SqlRegion } from '../types';
import { extractStrings } from './stringExtractor';
import { transformInterpolations } from './interpolations';
import {
  matchesSqlStatementStart,
  stripLeadingSqlComments,
  ALL_SQL_KEYWORDS,
  SQL_STATEMENT_KEYWORDS,
  MIN_SQL_STRING_LENGTH,
} from './patterns';

/**
 * Detect all SQL regions in a document.
 *
 * @param text - Full document text
 * @param languageId - Host language ID (typescript, python, java, csharp, etc.)
 * @param minKeywords - Minimum distinct SQL keywords for scoring-based detection (default: 2)
 * @returns Array of detected SQL regions
 */
export function detectSqlRegions(
  text: string,
  languageId: string,
  minKeywords: number = 2
): SqlRegion[] {
  const strings = extractStrings(text, languageId);
  const regions: SqlRegion[] = [];

  for (const str of strings) {
    const cleaned = transformInterpolations(str, languageId, () => languageId === 'csharp' ? '@__p__' : '__P__');
    if (isSqlString(cleaned, minKeywords)) {
      regions.push({
        startOffset: str.contentStart,
        endOffset: str.contentEnd,
        sqlText: cleaned,
        languageId,
        literal: str,
      });
    }
  }

  return regions;
}

/**
 * Check if a string content looks like SQL.
 *
 * Two-tier detection:
 * 1. Fast path: string starts with a SQL statement keyword (SELECT, INSERT, etc.)
 * 2. Scoring: string contains enough distinct SQL keywords and meets minimum length
 */
export function isSqlString(content: string, minKeywords: number = 2): boolean {
  const trimmed = content.trim();
  if (trimmed.length === 0) {
    return false;
  }

  // Fast path: starts with a SQL statement keyword and has a SQL shape
  // (rejects UI text such as 'delete', 'Create account', 'Delete item?').
  if (matchesSqlStatementStart(trimmed)) {
    // A lone keyword followed by whitespace is a statement being typed ("UPDATE |").
    const typing = /^\S+$/.test(trimmed) && /\s$/.test(content);
    return typing || hasStatementShape(stripLeadingSqlComments(trimmed));
  }

  // Skip pipe-delimited strings (e.g. "col1|col2|col3") — not SQL
  // This check runs AFTER the fast path so that genuine SQL containing '|'
  // literals (e.g. HASHBYTES concatenation) is not rejected.
  if ((trimmed.match(/\|/g) || []).length >= 2 && !trimmed.includes('||')) {
    return false;
  }

  // Scoring path: count distinct SQL keywords
  if (trimmed.length < MIN_SQL_STRING_LENGTH) {
    return false;
  }

  const distinctKeywords = countDistinctKeywords(trimmed);
  return distinctKeywords >= minKeywords;
}

/** Statements that are complete on their own, e.g. `COMMIT`. */
const STANDALONE_STATEMENTS = new Set(['COMMIT', 'ROLLBACK', 'BEGIN']);

/**
 * Keywords that rarely follow a statement verb in English UI text, so their presence
 * confirms SQL in any case (`delete from t`, `create table t`). Words such as ALL, IN,
 * AS or DEFAULT are left out: 'Select all items', 'Set as default'.
 */
const STRONG_FOLLOW_KEYWORD = /\b(?:FROM|WHERE|INTO|VALUES|JOIN|TABLE|INDEX|VIEW|PROCEDURE|FUNCTION|TRIGGER)\b/i;

/**
 * SQL punctuation that does not occur in short UI phrases: `@p`, `*`, `=`, `<>`, `;`,
 * `$1`, `#tmp`, `[col]`, `sp_name`, `dbo.proc`, `f()`, `:name`.
 */
const SQL_SYMBOL = /[@*=<>;$#[\]_`()]|\w\.\w|(?:^|[\s(=,]):\w/;

const UPPERCASE_KEYWORD = new RegExp(`\\b(?:${ALL_SQL_KEYWORDS.join('|')})\\b`);

/**
 * Decide whether text that starts with a statement keyword is SQL rather than prose
 * ('delete', 'Create account', 'Delete item?', 'Select all items').
 */
function hasStatementShape(source: string): boolean {
  // Source text keeps escape sequences ("select id\\nfrom t"); treat them as whitespace.
  const text = source.replace(/\\[ntr]/g, ' ').trim();
  const words = text.split(/\s+/);
  const keyword = words[0].match(/^[A-Za-z]+/)?.[0] ?? '';
  const upperCase = keyword === keyword.toUpperCase();
  if (words.length === 1) {
    return upperCase && words[0] === keyword && STANDALONE_STATEMENTS.has(keyword);
  }
  // Ignore sentence punctuation at the end ('Delete item?', 'Update now.').
  const rest = text.slice(words[0].length).replace(/[.!?]+\s*$/, '').trim();
  if (STRONG_FOLLOW_KEYWORD.test(rest) || SQL_SYMBOL.test(rest)) {
    return true;
  }
  // A single numeric/expression operand: 'SELECT 1', 'SELECT 1+1'.
  if (/^\S*\d\S*$/.test(rest)) {
    return true;
  }
  // Upper-case SQL style: 'BEGIN TRANSACTION', 'EXEC MyProc', 'SET NOCOUNT ON'.
  return upperCase && (words.length === 2 || UPPERCASE_KEYWORD.test(rest));
}

/**
 * Count the number of distinct SQL keywords in a string.
 * Returns 0 if no statement keyword (SELECT, INSERT, etc.) is present,
 * preventing false positives from common English words that happen to be
 * clause keywords (IS, NOT, ON, OR, IN, WITH, CHECK, etc.).
 */
function countDistinctKeywords(text: string): number {
  const seen = new Set<string>();
  let hasStatementKeyword = false;
  // Create regex locally to avoid shared mutable state
  const pattern = new RegExp(`\\b(?:${ALL_SQL_KEYWORDS.join('|')})\\b`, 'gi');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const kw = match[0].toUpperCase();
    seen.add(kw);
    if (SQL_STATEMENT_KEYWORDS_SET.has(kw)) {
      hasStatementKeyword = true;
    }
  }
  return hasStatementKeyword ? seen.size : 0;
}

/**
 * Statement keywords that reliably indicate SQL in scoring context.
 * WITH is excluded because it's a common English word; it's still detected
 * via fast path when the string starts with "WITH ..." (CTE).
 */
const SQL_STATEMENT_KEYWORDS_SET = new Set(
  SQL_STATEMENT_KEYWORDS
    .filter((k: string) => k !== 'WITH')
    .map((k: string) => k.toUpperCase())
);

/**
 * Find the SQL region at a specific document offset, if any.
 * Useful for checking if the cursor is inside a SQL string.
 */
export function findSqlRegionAtOffset(
  regions: SqlRegion[],
  offset: number
): SqlRegion | undefined {
  return regions.find(r => offset >= r.startOffset && offset <= r.endOffset);
}
