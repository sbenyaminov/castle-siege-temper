// The tiny build: the Castle Siege UI copied verbatim from the playground (src/lib/games, src/components/games, public/),
// plus src/temper/* (the Temper WebSocket transport and two Next.js shims), bundled into ../ui for temper-gateway to serve.
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

const BASE = "/apps/castle-siege/ui/";
const src = (p: string): string => fileURLToPath(new URL("./src/" + p, import.meta.url));

/** The copied UI loads its art and audio from "/games/castle-siege/..."; under the gateway that lives at BASE + "games/...". */
const rebaseAssets = (): Plugin => ({
  name: "rebase-castle-siege-assets",
  transform(code, id) {
    if (!id.includes("/src/") || !code.includes('"/games/castle-siege/')) return null;
    return { code: code.replaceAll('"/games/castle-siege/', '"' + BASE + 'games/castle-siege/'), map: null };
  },
});

export default defineConfig({
  base: BASE,
  plugins: [react(), tailwindcss(), rebaseAssets()],
  define: { "process.env.NEXT_PUBLIC_GAMES_HOST": JSON.stringify("temper.local") },
  resolve: {
    alias: [
      { find: "@/lib/games/ws-client", replacement: src("temper/ws-client.ts") },
      { find: "next/link", replacement: src("temper/next-link.tsx") },
      { find: "next/navigation", replacement: src("temper/next-navigation.ts") },
      { find: /^@\//, replacement: src("") },
    ],
  },
  build: { outDir: "../ui", emptyOutDir: true, chunkSizeWarningLimit: 2000 },
});
