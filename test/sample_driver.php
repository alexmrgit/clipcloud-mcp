<?php
// Runs the PHP sample through the test scenarios and prints the outcome as JSON (see samples.mjs).
require $argv[1] . '/clipcloud.php';

function err(callable $fn): string
{
    try {
        $fn();
        return 'no error';
    } catch (Throwable $e) {
        return $e->getMessage();
    }
}

function wait_for(string $id): array
{
    return clipcloud_wait_for_image($id, 0, 10);
}

$out = [];
putenv('CLIPCLOUD_API_KEY=clip-good');
$out['cost'] = clipcloud_check_cost('standard', 2);
$ok = wait_for(clipcloud_start_image('a cat', 'standard'));
$path = getenv('TMP_OUT') . '/php.webp';
clipcloud_save_image($ok['urls'][0], $path);
$out['ok'] = ['n' => count($ok['urls']), 'cost' => $ok['cost'], 'file' => substr(file_get_contents($path), 0, 4)];
$blocked = wait_for(clipcloud_start_image('blocked', 'standard'));
$out['blocked'] = ['n' => count($blocked['urls']), 'censored' => $blocked['censored']];
$out['flaky'] = count(wait_for(clipcloud_start_image('flaky', 'standard'))['urls']);
$out['weird'] = count(wait_for(clipcloud_start_image('weird', 'standard'))['urls']);
$lostId = clipcloud_start_image('lost', 'standard');
$out['lost'] = ['id' => $lostId, 'error' => err(fn() => wait_for($lostId))];
$out['nobalance'] = err(fn() => clipcloud_start_image('nobalance', 'standard'));
$out['badstyle'] = err(fn() => clipcloud_start_image('a cat', 'nope'));
putenv('CLIPCLOUD_API_KEY=clip-bad');
$out['badkey'] = err(fn() => clipcloud_start_image('a cat', 'standard'));
echo json_encode($out);
