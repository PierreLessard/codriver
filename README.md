# Co-Driver

A Discord bot for friends who race the daily stage on [rally52.com](https://rally52.com). Paste your
result in a channel and Co-Driver keeps the leaderboard, streaks, medals and a daily recap.

> **Unofficial fan project.** Co-Driver is not affiliated with, endorsed by or supported by rally52.
> It only reads results that players choose to paste, and never connects to the game.
> See [what it does and doesn't do](NOTICE.md).

## How it works

Finish a stage, press **Share** in the game, and paste the text in your rally channel:

```
🏁 RALLY52 #55
⏱️ 1:03.319 • driver
🗺️ Gravel • Finland • Sunny • 1.9 km
🎮 Play: https://rally52.com/
```

Co-Driver reacts to tell you what happened:

| Reaction | Meaning |
| --- | --- |
| ✅ | Recorded. Editing or deleting the message updates the leaderboard. |
| ⏪ | Not recorded: the share is from an earlier stage. |
| ❓ | Not recorded: no readable time in the share. |

Only the stage number and the time are required. The rest is shown when it's there.

## Commands

| Command | What it does |
| --- | --- |
| `/leaderboard` | Today, yesterday, the last 7 days or all time |
| `/me` | Your times, points, streak and medals |
| `/vs` | Head to head with a friend |
| `/time` | Record a time by hand |
| `/undo` | Take back your latest `/time` |
| `/play` | Post today's stage with a link to the game |
| `/pings` | Turn your mentions in recaps and reminders on or off |
| `/forget-me` | See or delete everything stored about you |
| `/ping` | Check that the bot is awake |
| `/setup` | Choose the channel and options *(Manage Server)* |
| `/board` | Clear or restore times on a day's board *(Manage Server)* |

Days roll over at 00:00 UTC. The day boards rank best times. The week and all-time boards use points:
1 for each day raced, plus 1 for each driver you beat or tied that day.

## Host it yourself

You need [Node.js 26](https://nodejs.org) and a Discord account. Everything is stored in one local
SQLite file, and the bot needs no open ports.

### 1. Create the Discord app

1. In the [Developer Portal](https://discord.com/developers/applications), create a **New Application**
   and copy its **Application ID**.
2. On the **Bot** page, press **Reset Token** and copy the token. Keep it secret.
3. On the same page, turn on **Message Content Intent**, so the bot can read pasted results.
4. Invite the bot to your server, with your Application ID in this link:

   ```
   https://discord.com/oauth2/authorize?client_id=APPLICATION_ID&scope=bot+applications.commands&permissions=85056
   ```

### 2. Run the bot

```sh
git clone https://github.com/PierreLessard/codriver.git
cd codriver
npm ci
cp .env.example .env    # then fill in your token and application ID
npm run build
npm start
```

### 3. Set it up in Discord

Run `/setup channel:#your-channel` in your server, then paste a result. `/setup` also has options for
the recap delay, the weekly recap, reminders, lead callouts and attempt summaries.

### Optional

- **Web leaderboard:** with the bot set up, run `npm run start:web` and open
  `http://localhost:5173/g/<server id>`. It's read-only.
- **Backups:** `npm run backup -- --dir backups` saves a copy of the database, and is safe while the
  bot runs.
- **Always on:** [`deploy/`](deploy/) has systemd units and a Caddy example for a Linux server.

## Being a good neighbour

Co-Driver is a notebook for friends, not a way into the game:

- It makes no requests to rally52, and doesn't scrape, automate, embed or modify anything.
- It uses none of the game's art, sound or code, and sends players to
  [rally52.com](https://rally52.com) to play.
- Its leaderboards are self-reported and just for fun. They aren't official results.
- It's free and non-commercial.

If you host it, please read [NOTICE.md](NOTICE.md), follow the game's
[fair play rules](https://rally52.com/fair-play), and don't present your bot as official. If you run
rally52 and would like something changed, please
[open an issue](https://github.com/PierreLessard/codriver/issues).

## Privacy

Co-Driver stores Discord IDs, display names, times and the details in a share. It doesn't store
message text, and has no analytics. The web leaderboard, if you run it, can be read by anyone with
the link. `/forget-me` deletes a player's data from the database; backups keep it until they're
rotated out.

## Development

```sh
npm run dev     # run the bot, restarting on changes
npm test
npm run lint
```

Issues and pull requests are welcome.

## License

[MIT](LICENSE), for Co-Driver's own code. RALLY52 and its name belong to their owner.
