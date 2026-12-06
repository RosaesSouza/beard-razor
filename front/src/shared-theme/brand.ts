// Identidade da marca num lugar só: nome e cores usados pelo tema, telas e PWA.
// (vite.config.js e index.html repetem nome e cor do tema, porque não importam TS.)
export const BRAND = {
  name: "Beard & Razor",
  description: "Agendamento e gestão da barbearia Beard & Razor.",
  colors: {
    /** verde-garrafa: menu, botões principais, cabeçalhos */
    primary: "#173d35",
    primaryDark: "#10302a",
    /** latão: destaques, ações secundárias (texto escuro por cima) */
    accent: "#c8963e",
    accentDark: "#b0802f",
    /** creme: texto sobre fundos escuros da marca */
    cream: "#f6efe2",
  },
} as const;
