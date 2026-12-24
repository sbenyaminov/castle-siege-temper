// The copied components read one Next.js public setting; Vite replaces it at build time (vite.config.ts "define").
declare const process: { env: { NEXT_PUBLIC_GAMES_HOST?: string } };
