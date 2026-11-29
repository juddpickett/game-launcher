// Production-only password gate for the Game Launchpad.
// Previews and branch deploys return undefined (bypass). The password is
// read from LAUNCHPAD_PASSWORD and is never logged or written to a cookie.
import {
  COOKIE_NAME,
  PUBLIC_PATHS,
  isProduction,
  isPublicPath,
  passwordsMatch,
  passwordToken,
  cookieMatches,
  cookieHeader
} from "../lib/auth.js";

export const config = {
  path: "/*",
  excludedPath: PUBLIC_PATHS,
  onError: "fail"
};

const OG_HEAD = `<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<title>Game Launchpad</title>
<meta name="description" content="A private launchpad for live and test games.">
<meta name="theme-color" content="#1a2230">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Game Launchpad">
<meta property="og:title" content="Game Launchpad">
<meta property="og:description" content="A private launchpad for live and test games.">
<meta property="og:url" content="https://game-launchpad-pickett.netlify.app/">
<meta property="og:image" content="https://game-launchpad-pickett.netlify.app/img/og-image.png">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Game Launchpad: icons for Sprocket, 2-by-2, Word Duel, Scroll Road, Mini Mischief, Reversal, and Liquid Sort">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Game Launchpad">
<meta name="twitter:description" content="A private launchpad for live and test games.">
<meta name="twitter:image" content="https://game-launchpad-pickett.netlify.app/img/og-image.png">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>
:root { color-scheme: dark; }
html, body { margin: 0; min-height: 100%; }
body {
  background: #1a2230; color: #f3f5f9;
  font-family: Inter, system-ui, -apple-system, "Segoe UI", sans-serif;
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  min-height: 100vh; padding: 32px 16px; box-sizing: border-box;
}
h1 { margin: 0 0 8px; font-size: 22px; font-weight: 600; letter-spacing: .02em; color: #a5afc2; }
p { margin: 0 0 20px; color: #a5afc2; font-size: 15px; text-align: center; max-width: 28ch; }
form { display: flex; flex-direction: column; gap: 12px; width: min(320px, 100%); }
label { font-size: 13px; color: #a5afc2; }
input[type=password] {
  width: 100%; box-sizing: border-box; margin-top: 6px; border: 0; border-radius: 12px;
  padding: 12px 14px; background: #2a364b; color: #f3f5f9; font-size: 16px;
}
button {
  border: 0; border-radius: 99px; padding: 12px 26px; background: #3fb67a; color: #fff;
  font: 600 15px Inter, system-ui, sans-serif; cursor: pointer;
}
.err { color: #f0a24e; }
</style>`;

function page(bodyInner) {
  return `<!doctype html>
<html lang="en">
<head>
${OG_HEAD}
</head>
<body>
<h1>Game Launchpad</h1>
${bodyInner}
</body>
</html>`;
}

function htmlResponse(bodyInner, status) {
  return new Response(page(bodyInner), {
    status: status || 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}

function unsetPage() {
  return htmlResponse("<p>Access isn&#39;t set up yet.</p>", 403);
}

function loginPage(wrong) {
  const note = wrong ? '<p class="err">That password didn&#39;t work.</p>' : "<p>Enter the password to open the launcher.</p>";
  return htmlResponse(
    note +
      '<form method="post" action="/" autocomplete="off">' +
      '<label>Password <input type="password" name="password" required autofocus autocomplete="current-password"></label>' +
      "<button type=\"submit\">Open</button>" +
      "</form>"
  );
}

function readPassword() {
  try {
    if (typeof Netlify === "undefined" || !Netlify.env || typeof Netlify.env.get !== "function") return "";
    const value = Netlify.env.get("LAUNCHPAD_PASSWORD");
    return typeof value === "string" ? value : "";
  } catch (e) {
    return "";
  }
}

export default async (request, context) => {
  if (!isProduction(context)) return;
  try {
    const url = new URL(request.url);
    if (isPublicPath(url.pathname)) return;

    const expected = readPassword();
    if (!expected) return unsetPage();

    const cookie = context && context.cookies && typeof context.cookies.get === "function"
      ? context.cookies.get(COOKIE_NAME)
      : null;
    if (await cookieMatches(cookie, expected)) return;

    if (request.method === "POST") {
      const type = (request.headers.get("content-type") || "").toLowerCase();
      if (type.indexOf("application/x-www-form-urlencoded") !== -1) {
        const form = await request.formData();
        const submitted = form.get("password");
        const submittedStr = typeof submitted === "string" ? submitted : "";
        if (await passwordsMatch(submittedStr, expected)) {
          const token = await passwordToken(expected);
          return new Response(null, {
            status: 303,
            headers: {
              Location: "/",
              "Set-Cookie": cookieHeader(token),
              "cache-control": "no-store"
            }
          });
        }
        return loginPage(true);
      }
    }

    return loginPage(false);
  } catch (e) {
    // Fail closed. Do not log the request, body, or password.
    return unsetPage();
  }
};
