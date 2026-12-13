# Privacy Policy - over9000games (RES-9000)

Effective: October 29, 2026

over9000games ("the app") is a Reddit Developer Platform app that runs retro games inside Reddit posts and generates new games with AI from text descriptions. This policy explains what the app stores and shares. It applies only to the app; Reddit's own [Privacy Policy](https://www.reddit.com/policies/privacy-policy) covers your use of Reddit.

## What the app stores

The app stores data in the storage Reddit provides to apps (Devvit Redis), scoped to the subreddit where the app is installed:

- **Leaderboard scores**: your Reddit username and your best score for each game post you play.
- **Game drafts**: games you create or edit, with their version history and your Reddit user ID. Drafts are deleted automatically 30 days after you last open or change them, or when you delete them.
- **Generation jobs**: the game description you type, the generated game code, the AI model used and your Reddit user ID. These records are kept to show results and recover interrupted generations; moderators can delete jobs older than 30 days.
- **Generation limit**: a count of the games you created or edited in the current hour, with your Reddit user ID, deleted after an hour.
- **Published games**: when you publish a game, its code, title, description, your username as the creator, and a screenshot of the game, which is uploaded to Reddit's media hosting.

The app does not collect your email address, location, contacts, payment information or browsing activity outside the app, and it does not use cookies or tracking. Your browser keeps a few settings for the app on your device (whether sound is on, the game description you are typing, and a score you asked to save after logging in); they are not sent anywhere until you use them.

## What the app shares

- **OpenAI**: to create or edit a game, the app sends your game description (and, when editing, the current game code) along with screenshots of the generated game to the OpenAI API. Your Reddit username and user ID are not sent. OpenAI processes this data under its [API data usage policies](https://openai.com/policies/api-data-usage-policies).
- **Reddit**: when you publish a game, the post is made from your own account, with the game's screenshot, and you can delete it like any other post. When you choose to share a high score, the comment is posted from your own account (as a reply under the post's stickied high scores comment, or top-level if you write your own message) and you can delete it like any other comment. All of this is public like any other Reddit content.

The app does not sell your data or share it with anyone else.

## Your choices

- You can delete your drafts in the app at any time.
- You can delete games you published by deleting their posts on Reddit.
- To have your scores, jobs or published games removed, open an issue at https://github.com/Berrry-Computer/over9000games/issues (do not include personal details in the issue; we will follow up) or ask a moderator of the subreddit to remove the post.

## Children

The app is intended for Reddit users, who must meet Reddit's minimum age requirements.

## Changes

Updates to this policy are published in this file, with the change history visible on GitHub.

## Contact

Questions: https://github.com/Berrry-Computer/over9000games/issues
