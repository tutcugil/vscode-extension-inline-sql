# Changelog

## 0.3.1

### Fixed

- Resize the extension icon to 256×256 pixels; the VS Code Marketplace rejected 0.3.0 because the icon exceeded 1024×1024. A test now checks the icon size.

## 0.3.0

### Added

- `ssl` and `sslRejectUnauthorized` connection settings: TLS for PostgreSQL and MySQL, and control over encryption and certificate checks for SQL Server.
- **Refresh Schema Cache** explains why it cannot run (untrusted workspace, no or unknown active connection, unset `passwordEnv` variable, invalid settings).
- Highlighting in every visible editor, including split views.

### Changed

- Short UI strings that only start with a statement word (`'delete'`, `'Create account'`, `'Delete item?'`, `type: 'UPDATE'`) are no longer detected, highlighted or validated as SQL.
- Completion no longer waits for a slow or unreachable database; the schema loads in the background.
- **Format All SQL in File** reports strings it could not format in one summary warning.

### Fixed

- Validation warnings land on the offending token when interpolations, `@params`, bracket identifiers or other normalized syntax come before the error, and on the right statement in multi-statement T-SQL blocks.
- SQL strings after JSX closing or self-closing tags were missed.
- `#` in Python f-string format specs (`{x:#x}`) was read as a comment.
- Java text blocks gained or lost indentation on every format run; blank lines between statements no longer receive trailing whitespace.
- Quotes and semicolons inside SQL comments split T-SQL blocks incorrectly.
- Regex literals with quotes inside template interpolations (`${s.replace(/'/g, "")}`) broke detection.
- Interpolations with nested braces (`${fn({ a })}`) were only partly highlighted.
- An invalid host or port setting showed an error on every completion request.
- Validation slowed down quadratically on strings with many blank lines.

### Maintenance

- Unit tests grew from 106 to over 300, with a reusable VS Code API stub.
- CI runs as staged jobs (build → lint, typecheck, unit tests, audit → package); the release workflow reuses CI, grants write permissions only to publishing jobs and tags the merged commit.
- Dependency updates and npm `overrides` resolve all open Dependabot and `npm audit` advisories.

## 0.2.1

### Fixed

- Publish test npm packages with the explicit `test` dist-tag and stable packages with `latest`, fixing prerelease publication failures.

## 0.2.0

### Added

- Adopt the blue-and-orange folded ribbon (Akış) as the extension icon.
- Read formatting preferences from the nearest `.sql-formatter.json` within the document's workspace folder. File options override VS Code settings, and saved changes apply on the next formatting command.
- Support shared SQL dialect, casing, indentation, tab and layout options while preserving host-language interpolation expressions.
- Resolve configuration independently for each workspace folder and through the VS Code filesystem for remote workspaces.
- Document configuration precedence, supported options, troubleshooting and release preparation.

### Fixed

- Report invalid configuration without editing source code, and cancel formatting if the document changes during configuration loading.
- Preserve interpolation expressions and valid host string syntax when formatting; leave unsupported escape sequences, multiline SQL values and single-line raw strings unchanged.
- Handle nested template expressions, Python f-string expressions and C# raw string delimiters more accurately.
- Restore completion at the end of SQL strings and refresh expired schema metadata on demand.
- Discard stale schema requests after connection changes and keep same-named tables in separate database schemas.

### Security and maintenance

- Restrict database driver loading to trusted workspaces, read connections from User settings and support passwords through environment variables.
- Prevent driver errors from exposing credentials in messages and exclude local configuration files from published packages.
- Update dependencies, migrate ESLint configuration, add CI checks and automate dependency update checks.
