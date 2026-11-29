<?php
// ClipCloud API client for PHP 7.4+ (curl extension).
// Reads the CLIPCLOUD_API_KEY environment variable. Run this on a server; never print the key to a page.

const CLIPCLOUD_SOFT_ID = null; // your soft_id number if you joined the referral program, for example 1742

function clipcloud_base(): string
{
    return getenv('CLIPCLOUD_BASE_URL') ?: 'https://clipcloud.clipai.pro';
}

/** Sends a request. Returns [http status, decoded JSON or []]. Throws on network errors. */
function clipcloud_request(string $method, string $path, ?array $body = null): array
{
    $key = getenv('CLIPCLOUD_API_KEY');
    if (!$key) {
        throw new RuntimeException('CLIPCLOUD_API_KEY is not set');
    }
    $ch = curl_init(clipcloud_base() . $path);
    $headers = ['Authorization: Bearer ' . $key];
    if ($body !== null) {
        $headers[] = 'Content-Type: application/json';
        curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode($body));
    }
    curl_setopt_array($ch, [
        CURLOPT_CUSTOMREQUEST => $method,
        CURLOPT_HTTPHEADER => $headers,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => 60,
    ]);
    $raw = curl_exec($ch);
    if ($raw === false) {
        $error = curl_error($ch);
        throw new RuntimeException('Could not reach ClipCloud: ' . $error);
    }
    $status = curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    $data = json_decode($raw, true);
    return [$status, is_array($data) ? $data : []];
}

/**
 * Starts a generation and returns its creation_id. Save the id before waiting.
 * If this throws "Could not reach ClipCloud", the generation may still have started: do not call it again automatically.
 */
function clipcloud_start_image(string $prompt, string $styleName = 'HD-HQ', array $options = []): string
{
    $body = array_merge(['prompt' => $prompt, 'styleName' => $styleName], $options);
    if (CLIPCLOUD_SOFT_ID !== null) {
        $body['soft_id'] = CLIPCLOUD_SOFT_ID;
    }
    [$status, $data] = clipcloud_request('POST', '/api/creation', $body);
    if ($status !== 200 || empty($data['success']) || empty($data['creation_id'])) {
        throw new RuntimeException('ClipCloud ' . $status . ': ' . ($data['message'] ?? 'no creation_id in the answer'));
    }
    return $data['creation_id'];
}

/** Price of a request in credits (1 credit = $0.0025). Nothing is generated or charged. */
function clipcloud_check_cost(string $styleName = 'HD-HQ', int $count = 1): float
{
    [$status, $data] = clipcloud_request('POST', '/api/creation', [
        'prompt' => 'price check', 'styleName' => $styleName, 'count' => $count, 'check_cost' => true,
    ]);
    if ($status !== 200 || empty($data['success'])) {
        throw new RuntimeException('ClipCloud ' . $status . ': ' . ($data['message'] ?? 'unexpected answer'));
    }
    return (float) $data['cost'];
}

/**
 * Checks the generation every 30 seconds until it is finished.
 * Returns ['urls' => [...], 'cost' => ?, 'free_cost' => ?, 'censored' => int]. urls can be empty if the content filter blocked everything.
 * In a web request, call this from a background job (cron, queue), not while the visitor waits.
 */
function clipcloud_wait_for_image(string $creationId, int $interval = 30, int $timeout = 1800): array
{
    $giveUpAt = time() + $timeout;
    while (time() < $giveUpAt) {
        sleep($interval);
        try {
            [$status, $data] = clipcloud_request('GET', '/api/creation/' . rawurlencode($creationId));
        } catch (RuntimeException $e) {
            continue; // network error: check the same generation again
        }
        if (in_array($status, [429, 502, 503, 504], true)) {
            continue; // temporary
        }
        if ($status === 200 && empty($data['success']) && ($data['censored'] ?? 0) > 0) {
            return ['urls' => [], 'cost' => $data['cost'] ?? null, 'free_cost' => $data['free_cost'] ?? null, 'censored' => $data['censored']]; // all images blocked
        }
        if ($status !== 200 || empty($data['success'])) {
            // 500: unknown id or a server error. Stop and report; do not start a new generation.
            throw new RuntimeException('ClipCloud ' . $status . ': ' . ($data['message'] ?? 'unexpected answer') . ' (creation_id ' . $creationId . ')');
        }
        if (isset($data['results']) && is_array($data['results'])) {
            return [
                'urls' => $data['results'],
                'cost' => $data['cost'] ?? null,
                'free_cost' => $data['free_cost'] ?? null,
                'censored' => $data['censored'] ?? 0,
            ];
        }
    }
    throw new RuntimeException('ClipCloud generation ' . $creationId . ' is not ready after ' . intdiv($timeout, 60) . ' minutes');
}

/** Downloads an image right away (the links are temporary) and saves it as a .webp file. */
function clipcloud_save_image(string $url, string $path): void
{
    $ch = curl_init($url);
    curl_setopt_array($ch, [CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 120, CURLOPT_FOLLOWLOCATION => true]);
    $data = curl_exec($ch);
    $status = curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    if ($data === false || $status !== 200) {
        throw new RuntimeException('Image download failed: ' . $status . ($status === 404 ? ' (the link has expired)' : ''));
    }
    file_put_contents($path, $data);
}

// Example:
//   $id = clipcloud_start_image('A cozy cabin in a snowy forest at dusk, warm light in the windows', 'HD-HQ');
//   $result = clipcloud_wait_for_image($id);
//   if ($result['urls']) clipcloud_save_image($result['urls'][0], 'cabin.webp');
