import type { PGlite } from '@electric-sql/pglite';

export function oneConnectionAtATime(database: PGlite): PGlite;
