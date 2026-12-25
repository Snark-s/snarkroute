<?php
header("Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
header('X-Frame-Options: DENY');
header('X-Content-Type-Options: nosniff');
header('X-Robots-Tag: noindex, nofollow');
header('Referrer-Policy: no-referrer');
header('Cache-Control: no-cache');
header('Content-Type: text/html; charset=utf-8');
$v = substr(md5((string) @filemtime(__DIR__ . '/app.js') . @filemtime(__DIR__ . '/style.css')), 0, 8);
?><!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#15171c">
<meta name="robots" content="noindex">
<title>Пульт</title>
<link rel="manifest" href="manifest.webmanifest">
<link rel="icon" href="icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="style.css?<?php echo $v; ?>">
</head>
<body>
<header><h1>Мастерская</h1><p id="link" role="status">Загрузка</p></header>
<main id="main"></main>
<nav id="tabs" hidden></nav>
<div id="toast" role="alert" hidden></div>
<noscript>Пульту нужен JavaScript.</noscript>
<script src="app.js?<?php echo $v; ?>"></script>
</body>
</html>
