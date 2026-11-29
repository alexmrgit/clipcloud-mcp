# ClipCloud API with curl. Set the key first: export CLIPCLOUD_API_KEY=clip-...

# 1. Start a generation. The answer has the creation_id.
curl -s https://clipcloud.clipai.pro/api/creation \
  -H "Authorization: Bearer $CLIPCLOUD_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"prompt": "A cozy cabin in a snowy forest at dusk, warm light in the windows", "styleName": "HD-HQ"}'
# {"success":true,"creation_id":"12345678-abcd-ef12-3456-7890abcdef12"}

# 2. Check it about every 30 seconds until the answer has "results".
curl -s https://clipcloud.clipai.pro/api/creation/12345678-abcd-ef12-3456-7890abcdef12 \
  -H "Authorization: Bearer $CLIPCLOUD_API_KEY"
# {"success":true,"message":"In progress","status":"in_progress","creation_id":"..."}
# {"success":true,"creation_id":"...","cost":1.9,"censored":0,"results":["https://clipcloud.clipai.pro/images/....webp"]}

# 3. Download the image right away: the link is temporary.
curl -s -o cabin.webp "https://clipcloud.clipai.pro/images/....webp"

# Price without generating:
curl -s https://clipcloud.clipai.pro/api/creation \
  -H "Authorization: Bearer $CLIPCLOUD_API_KEY" -H "Content-Type: application/json" \
  -d '{"prompt": "price check", "styleName": "HD-HQ", "check_cost": true}'
# {"success":true,"cost":1.9}

# Balance: {"success":true,"balance":431.9,"free_balance":25}
curl -s https://clipcloud.clipai.pro/api/users/mybalance -H "Authorization: Bearer $CLIPCLOUD_API_KEY"

# Live list of styles
curl -s https://clipcloud.clipai.pro/api/styles -H "Authorization: Bearer $CLIPCLOUD_API_KEY"
