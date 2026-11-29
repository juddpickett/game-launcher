# Game Launchpad

One page with an icon per game. The Live tab opens each game's live site, and the Test tab opens its newest test deploy, with the build number under the icon.

Files: index.html (the page) and games.json (the list it reads).
Netlify site: game-launchpad-pickett (site id a746b999-aebf-466c-8a33-91bba2f83b9a). Deploy it as a draft only, never with --prod.
Launcher link: https://launchpad--game-launchpad-pickett.netlify.app
(Opens only when signed in to Netlify. Netlify may delete a draft that hasn't been redeployed for 30 days; any redeploy keeps it.)

First deploy, from the repo folder:

    netlify deploy --site a746b999-aebf-466c-8a33-91bba2f83b9a --dir . --alias launchpad

## Add to your Grok publish routine

After every Netlify deploy of a game, also update the launcher:

1. In your game-launcher clone, run: git pull
2. Open games.json. Find the entry whose "site" is the Netlify site you just deployed. If there is none, add one:
   { "id": "", "name": "<Game name>", "site": "<site>", "liveUrl": "https://<site>.netlify.app/", "testUrl": null, "testBuild": null, "testDate": null }
3. If it was a test (draft) deploy: set "testUrl" to the draft URL the deploy printed (the "Website draft URL"), "testBuild" to the build number you just deployed, and "testDate" to today's date as YYYY-MM-DD.
   If it was a production deploy: leave the test fields as they are.
4. Set the top-level "updated" to today's date. Keep the file valid JSON.
5. Commit and push: git commit -am "Launcher: <game> <build>" && git push
6. Redeploy the launcher as a draft, never with --prod:
   netlify deploy --site a746b999-aebf-466c-8a33-91bba2f83b9a --dir . --alias launchpad
7. Report the launcher link: https://launchpad--game-launchpad-pickett.netlify.app

## Production password (v1.2)

When the site is published to production, an Edge Function asks for a password. Previews and the launchpad draft stay open (they already require a Netlify login). The share image and favicon stay public so a text-message preview can load.

Set the password in the Netlify UI or CLI as `LAUNCHPAD_PASSWORD` for the production context only. Never put it in this repo. After changing the variable, deploy again so the function picks it up. If the variable is missing on production, the gate stays closed.
