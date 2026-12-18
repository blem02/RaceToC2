![Multiplayer Practice Game to Prepare for English Tests](picture_collage.png)

## Playing RaceToC2

- **npm** — Run `npm ci` and `npm start`, then open [localhost:3000](http://localhost:3000). The npm server listens on the loopback interface.
- **Sites** — Open the [RaceToC2 Site](https://race2c2.frizzyhoopoe64.chatgpt.site). The hosted game runs independently of your computer.

On Sites, choose **Host a new game** to create a room and get a four-digit invite code. Choose **Join another game** to enter a code. Returning players can pick a saved room under **Rejoin a game**. Each room has its own host and race. Use **Game options** to return to the chooser.

The npm version uses one local lobby. Enter a name and press **Join**. The first player becomes host. Reopen the same address in the same browser profile to rejoin automatically. After an npm server restart, everyone presses **Join** again. The original host keeps control by joining with their saved name and browser within the expiry window.

The game keeps player keys in browser `localStorage` and uses no cookies for rejoining. Clearing site data removes those keys.

Sites rooms expire after three minutes with nobody in the room. Sites clears the room and removes its saved Rejoin link on the next visit. The npm lobby expires after five minutes and becomes available for a new host.

Read and Complete and Select offer B1, B2, C1 and C2. Each level has 50 Sprint sentences, 50 Long-distance one-point sentences, 50 longer passages shared across point values, and 50 Select words split equally between real and invented words.

## Building the Sites version

Run `node sites/race-to-c2/build.mjs` to build the Worker from the current game files. For a Sites publication, run `node sites/race-to-c2/build.mjs --stage <separate-checkout-directory>` to copy the deployment sources into a dedicated checkout. Run `node build.mjs` there and publish through Sites with the included database migration. The Sites build excludes the npm host file and local race data. Local edits take effect on Sites after republishing.
