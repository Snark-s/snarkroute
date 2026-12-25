<?php
/**
 * Пульт Мастерской: почтовый ящик между телефоном владельца и домашним компьютером.
 * Хостинг хранит только шифротекст: ключ AES остаётся в телефоне и в Мастерской. Здесь лежат лишь sha256 двух
 * пропусков (client, agent), выведенных из того же ключа. Совместимо с PHP 5.6 (её даёт Beget по умолчанию).
 */
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
header('X-Content-Type-Options: nosniff');
header('X-Robots-Tag: noindex, nofollow');

define('MAX_BODY', 900000);
define('KEEP_SECONDS', 172800);

function out($code, $data) { http_response_code($code); echo json_encode($data); exit; }

$store = getenv('PULT_STORE') ? getenv('PULT_STORE') : __DIR__ . '/box';
/* Каждый сайт Beget работает под своим пользователем и видит только свою папку, поэтому ящик лежит рядом со страницей.
   Файлы начинаются с выхода из PHP: прямой запрос вернёт пустоту, даже если .htaccess не сработает. */
define('GUARD', '<?php exit; ?>');
function load($path) { $text = (string) @file_get_contents($path); return strpos($text, GUARD) === 0 ? @json_decode(substr($text, strlen(GUARD)), true) : null; }
if ($_SERVER['REQUEST_METHOD'] !== 'POST') out(405, array('ok' => false, 'error' => 'POST only'));
$raw = file_get_contents('php://input', false, null, 0, MAX_BODY + 1);
if (strlen($raw) > MAX_BODY) out(413, array('ok' => false, 'error' => 'too large'));
$body = json_decode($raw, true);
if (!is_array($body)) out(400, array('ok' => false, 'error' => 'bad json'));

$auth = load($store . '/auth.php');
$token = isset($_SERVER['HTTP_X_PULT_TOKEN']) ? (string) $_SERVER['HTTP_X_PULT_TOKEN'] : '';
$hash = hash('sha256', $token);
$role = '';
if (is_array($auth) && $token !== '') {
  foreach (array('client', 'agent') as $name) if (isset($auth[$name]) && hash_equals((string) $auth[$name], $hash)) $role = $name;
}
if ($role === '') out(401, array('ok' => false, 'error' => 'no access'));

function valid_id($id) { return is_string($id) && preg_match('/^[a-f0-9]{32}$/', $id); }
function valid_blob($blob, $max) { return is_string($blob) && strlen($blob) <= $max && preg_match('/^[A-Za-z0-9_-]{20,}$/', $blob); }

$lock = fopen($store . '/lock.php', 'c');
if (!$lock || !flock($lock, LOCK_EX)) out(503, array('ok' => false, 'error' => 'locked'));
$file = $store . '/mail.php';
$box = load($file);
if (!is_array($box)) $box = array();
$box += array('commands' => array(), 'results' => array(), 'snapshot' => null, 'agentAt' => 0, 'viewerAt' => 0);
$now = time();
$dirty = false;
foreach (array('commands', 'results') as $list) foreach ($box[$list] as $id => $item) {
  if ($now - $item['at'] > KEEP_SECONDS) { unset($box[$list][$id]); $dirty = true; }
}
$action = isset($body['action']) ? $body['action'] : '';
$answer = null;

if ($role === 'client' && $action === 'send') {
  $id = isset($body['id']) ? $body['id'] : null; $blob = isset($body['blob']) ? $body['blob'] : null;
  if (!valid_id($id) || !valid_blob($blob, 120000)) out(400, array('ok' => false, 'error' => 'bad command'));
  if (!isset($box['commands'][$id]) && !isset($box['results'][$id])) {
    if (count($box['commands']) >= 50) out(429, array('ok' => false, 'error' => 'queue is full'));
    $box['commands'][$id] = array('blob' => $blob, 'at' => $now);
  }
  $box['viewerAt'] = $now; $dirty = true;
  $answer = array('ok' => true);
} elseif ($role === 'client' && $action === 'read') {
  if ($now - $box['viewerAt'] >= 10) { $box['viewerAt'] = $now; $dirty = true; }
  $have = isset($body['have']) ? $body['have'] : ''; $snapshot = $box['snapshot'];
  $ids = isset($body['ids']) && is_array($body['ids']) ? array_slice($body['ids'], 0, 50) : array();
  $results = array(); $waiting = array();
  foreach ($ids as $id) {
    if (!valid_id($id)) continue;
    if (isset($box['results'][$id])) $results[$id] = $box['results'][$id]['blob'];
    elseif (isset($box['commands'][$id])) $waiting[] = $id;
  }
  $answer = array('ok' => true, 'now' => $now, 'agentAt' => $box['agentAt'], 'results' => (object) $results, 'waiting' => $waiting,
    'snapshot' => $snapshot && $snapshot['tag'] !== $have ? $snapshot : null);
} elseif ($role === 'agent' && $action === 'poll') {
  $done = isset($body['done']) && is_array($body['done']) ? $body['done'] : array();
  foreach (array_slice($done, 0, 50) as $item) {
    if (!is_array($item) || !valid_id(@$item['id']) || !valid_blob(@$item['blob'], 120000)) continue;
    unset($box['commands'][$item['id']]);
    $box['results'][$item['id']] = array('blob' => $item['blob'], 'at' => $now);
    $dirty = true;
  }
  if (count($box['results']) > 100) $box['results'] = array_slice($box['results'], -100, null, true);
  if (isset($body['snapshot']) && valid_blob($body['snapshot'], 700000)) {
    $box['snapshot'] = array('blob' => $body['snapshot'], 'at' => $now, 'tag' => substr(hash('sha256', $body['snapshot']), 0, 16));
    $dirty = true;
  }
  if ($now - $box['agentAt'] >= 5) { $box['agentAt'] = $now; $dirty = true; }
  $commands = array();
  foreach ($box['commands'] as $id => $item) $commands[] = array('id' => (string) $id, 'blob' => $item['blob'], 'at' => $item['at']);
  $answer = array('ok' => true, 'now' => $now, 'viewerAt' => $box['viewerAt'], 'commands' => $commands);
} else out(400, array('ok' => false, 'error' => 'unknown action'));

if ($dirty) {
  $temporary = $store . '/mail.new.php';
  if (file_put_contents($temporary, GUARD . json_encode($box)) === false || !rename($temporary, $file)) out(503, array('ok' => false, 'error' => 'not saved'));
}
flock($lock, LOCK_UN);
out(200, $answer);
