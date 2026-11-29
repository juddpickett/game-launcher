// Per-game gate settings. Not secret. Copy to <game repo>/netlify/lib/gate-config.js and fill in.
export default {
  site: "example-game",                                   // the Netlify site name (example-game.netlify.app)
  name: "Example Game",
  launcher: "https://game-launchpad-pickett.netlify.app", // live launcher; previews can override with GATE_LAUNCHER_URL
  publicPaths: ["/img/og-image.png", "/favicon.svg"],     // share image, favicon, manifest
  shareTags: '<meta property="og:title" content="Example Game">',
  rooms: true,                                            // online invite links get room passes
  roomRe: /^[A-Z0-9]{5}$/,                                // the game's room code shape
  roomPages: ["/", "/index.html"]                         // pages a room guest may open
};
