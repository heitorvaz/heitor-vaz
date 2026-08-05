/**
 * Mascaramento de dado pessoal (ARCHITECTURE.md secao 8).
 *
 * `patterns` decide o que e dado pessoal, `mask` decide como ele aparece depois. O
 * ingest e o worker consomem so este barril.
 */

export * from './patterns';
export * from './mask';
export * from './columns';
export * from './event-mode';
