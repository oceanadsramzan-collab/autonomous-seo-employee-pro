<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://ai.google.dev/static/site-assets/images/share-ais-513315318.png" />
</div>

# Run and deploy your AI Studio app

This contains everything you need to run your app locally.

View your app in AI Studio: https://ai.studio/apps/92da7391-9966-4c67-9d05-2823a1f2fa23

## Run Locally

**Prerequisites:**  Node.js


1. Install dependencies:
   `npm install`
2. Set the `GEMINI_API_KEY` in [.env.local](.env.local) to your Gemini API key
3. Run the app:
   `npm run dev`

## Release verification

Use Node.js 22.16 or newer (and meet dependency engine requirements). Run `npm install`, then `npm run check`. See UPGRADE_STATUS.md for actual test results and remaining limitations. The GitHub Actions workflow repeats these checks on push. This is a development candidate, not a production release. Keep live WordPress access disabled.
