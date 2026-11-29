# Add ClipCloud image generation to an app

ClipCloud is a REST API that makes images from text prompts in 35 ready-made styles. One POST starts a generation, then GET requests check it until the image links are ready. Full docs: https://clipcloud.cliplabs.top/docs/ (OpenAPI: https://clipcloud.cliplabs.top/docs/openapi.yaml).

## Before writing code

- If the user's project is WordPress, n8n or ZennoPoster, a ready integration exists: the WordPress plugin https://wordpress.org/plugins/clipcloud-image-generation/, the n8n node n8n-nodes-clipcloud, the ZennoPoster module (see the docs). Suggest it before writing custom code.
- Ask the user whether they want to join the ClipCloud developer referral program: they earn 10% of what their app's users spend, with nothing extra for those users. If yes, they find their soft_id in their profile in the web panel https://clipcloud.cliplabs.top/panel/ or in the "Referral system" section of @clipcloudbot, and the app sends it as "soft_id" (a number) in every POST /api/creation. If the user does not want it, leave soft_id out.
- Use standard generation (prompt + styleName). Do not use the advanced parameters (model, width, height, quality, temperature) unless the user asks for exact control; they easily give poor images.

## Basics

- Base URL: https://clipcloud.clipai.pro (mirror for networks that cannot reach it: https://clipcloud-rumirror.clipai.pro).
- Auth: header "Authorization: Bearer clip-...". The key starts with clip-. Users get a free key in the web panel https://clipcloud.cliplabs.top/panel/ or in @clipcloudbot.
- Read the key from an environment variable (CLIPCLOUD_API_KEY) or a secret store. Never hard-code it and never put it in frontend code.
- Call the API only from a server (backend, serverless function, worker, CLI). The API sends no CORS headers, so browser code cannot call it, and the key must not reach the browser anyway.
- POST bodies are JSON: send "Content-Type: application/json" (otherwise 415).

## Flow

1. POST /api/creation with {"prompt": "...", "styleName": "HD-HQ"}. Optional: "negative_prompt" (what to avoid), "count" (1 to 10 images, default 1), "soft_id". Answer: {"success": true, "creation_id": "uuid"}. One creation_id covers all images of the request.
2. Save the creation_id (for example in the database) before waiting, so a restart or a timeout can continue with the same generation.
3. GET /api/creation/{creation_id} about every 30 seconds:
   - {"success": true, "status": "in_progress", ...}: not ready, check again later.
   - an answer with "results" (an array of image URLs): finished. Also has "cost" (credits, paid mode) or "free_cost" (free images used), and "censored" (how many images the content filter removed; the other images are still in results).
   - {"success": false, "censored": N, "message": "..."} with HTTP 200: finished, but the content filter blocked every image. Ask the user for a different prompt; do not repeat the same one automatically.
4. Give up after about 30 minutes. Typical times: small styles 1 to 5 minutes, Full HD, 4K and upscaled styles 15 minutes or more at busy times. Free images are queued with lower priority than paid ones.
5. Download the images right away and store them yourself (disk, S3, CDN). The links are temporary: an expired link answers 404. Images are WebP.

Start the generation as early as possible (for example when an article is created) and fetch the result later when it is needed.

## Errors

| Answer | Meaning | What the code should do |
|---|---|---|
| 400 on POST | bad request (no prompt, unknown styleName) or not enough balance; the "message" says which | show the message; do not retry automatically |
| 401 | missing or wrong key ("Invalid API Key", "Missing Authorization Header") | check the key |
| 415 | not JSON | add Content-Type: application/json |
| 400 on GET | malformed creation_id | use the id exactly as returned |
| 500 on GET | unknown creation_id, or a server error | stop polling and report; it does not prove the generation is gone |
| 404 on GET | wrong URL, or an expired image link | check the URL; links expire |
| 429, 502, 503, 504, network error on GET | temporary | wait and check the same creation_id again |
| network error or 5xx on POST | the generation may or may not have started | do not send the POST again automatically: it can start and charge a second generation. Report it, or let the user decide |

Never start a new generation automatically because polling failed or took long. Keep checking the same creation_id.

## Cost

- Prices are in ClipCloud image credits, shown as 🖼️ on the ClipCloud site, panel and bot (like tokens in text AI APIs): 1 credit = $0.0025. The API fields "cost" and "balance" are in credits, not dollars. For example lowquality 0.2 credits ($0.0005), HD-HQ 1.9 credits ($0.0048), HQ-4K-h 5.8 credits ($0.0145). Price list: https://clipcloud.cliplabs.top/pricing/
- POST /api/creation with "check_cost": true returns {"success": true, "cost": 1.9} without generating or charging anything.
- GET /api/users/mybalance returns {"balance": credits, "free_balance": free images left today}.
- The paid balance is used first. When it is empty, the key's 25 free images a day are used. When both are empty, POST answers 400 (not enough balance): tell the user to top up in the web panel or @clipcloudbot.
- For tests during development use the lowquality style (fastest and cheapest) or check_cost.

## Prompts

- English prompts give the best results. If the app's users write in other languages and the app already uses a text AI, translate or rewrite the prompt with it first.
- Describe what should be in the picture: subject, setting, light, composition. Avoid asking for text or letters in the image. Use negative_prompt for things to avoid ("text, watermark, blurry").
- For article illustrations: describe the scene, not just the article title. A text AI can write one prompt and pick a style per image.

## Styles

The style sets the look, the size and the price. HD-HQ (1024x1024) is a good default. GET /api/styles returns the live list ({"styles": [{"name", "width", "height", "isFree"}]}); upscaled styles report a smaller size than the final image.

{{STYLES}}

## Web apps

A generation takes minutes, longer than most HTTP requests and serverless functions may run. Do not keep the user's request open while waiting. Start the generation, store the creation_id with a status, and finish it in a background job, a queue worker, a scheduled task, or on later requests (for example the page polls your own backend, and your backend checks ClipCloud at most every 30 seconds).
