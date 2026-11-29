<?php
/**
 * Download and install the Flux Setup zip.
 * HTTPS only, no redirect to another scheme, size cap, path check, optional SHA-256 pin.
 *
 * A zip from the official sources (updater.fluxwp.com, github.com/FluxWP) is installed only when its
 * Ed25519 release signature verifies: the same key and message as FLXU_Signature in Flux Setup itself
 * ("flx-sig/1\n<slug>\n<version>\n<zip sha256 hex>", file {"v":1,"kid":"<16 hex>","sig":"<base64>"}).
 * The private key lives only in the release workflow, so a compromised update server or a swapped
 * download cannot put its own code on a new site. A custom FLUXWP_SETUP_URL elsewhere is not checked.
 * Emergency switch: FLUXWP_SETUP_SIGNATURE=off.
 */
declare(strict_types=1);

const FLX_SETUP_MAX_BYTES = 33554432;
const FLX_SETUP_MAX_UNCOMPRESSED = 134217728;
const FLX_SETUP_MAX_ENTRIES = 4000;
const FLX_SETUP_UPDATER = 'https://updater.fluxwp.com/v1/download/flx-setup/latest.zip';
const FLX_SETUP_UPDATER_HOST = 'updater.fluxwp.com';
const FLX_SETUP_GITHUB_OWNER = 'fluxwp';
const FLX_SETUP_SIG_MAX_BYTES = 4096;
// First release that verifies the signature of its own updates; an older signed zip is refused.
const FLX_SETUP_MIN_VERSION = '1.6.1';
// Trusted release keys: kid (first 16 hex of sha256(public key)) => base64 public key. Same list as
// FLXU_Signature::KEYS in Flux Setup; a new key is added here first, the old one leaves a release later.
const FLX_SETUP_KEYS = [
	'62a6e76c0e412d9d' => 'PxeM00rC+xjZAhAGFGwxk/mHa2lb9AL0rFCw07SiH7E=',
];

function flx_setup_fail(string $message): void {
	fwrite(STDERR, "Flux Setup: $message\n");
	exit(1);
}

function flx_setup_https_url(string $url): bool {
	if ($url === '' || preg_match('/[\s\x00-\x1f]/', $url)) {
		return false;
	}
	$parts = parse_url($url);
	if (!is_array($parts)) {
		return false;
	}
	if (isset($parts['user']) || isset($parts['pass'])) {
		return false;
	}
	return strtolower((string) ($parts['scheme'] ?? '')) === 'https' && ($parts['host'] ?? '') !== '';
}

function flx_setup_resolve_location(string $base, string $location): string {
	$location = trim($location);
	if ($location === '' || str_starts_with($location, '//') || preg_match('/[\s\x00-\x1f]/', $location)) {
		return '';
	}
	if (preg_match('#^[a-z][a-z0-9+.-]*://#i', $location)) {
		return $location;
	}
	$parts = parse_url($base);
	if (!is_array($parts) || empty($parts['scheme']) || empty($parts['host'])) {
		return '';
	}
	$origin = $parts['scheme'] . '://' . $parts['host'];
	if (isset($parts['port'])) {
		$origin .= ':' . $parts['port'];
	}
	if (str_starts_with($location, '/')) {
		return $origin . $location;
	}
	$path = $parts['path'] ?? '/';
	$dir = substr($path, 0, (int) strrpos($path, '/') + 1);
	return $origin . $dir . $location;
}

function flx_setup_download(string $url, string $dest, int $maxBytes = FLX_SETUP_MAX_BYTES, int $maxRedirects = 4): void {
	$current = $url;
	for ($hop = 0; $hop <= $maxRedirects; $hop++) {
		if (!flx_setup_https_url($current)) {
			throw new RuntimeException('URL must be https');
		}
		$context = stream_context_create([
			'http' => [
				'method' => 'GET',
				'timeout' => 30,
				'follow_location' => 0,
				'max_redirects' => 0,
				'ignore_errors' => true,
				'header' => "User-Agent: fluxwp-docker\r\nAccept: application/octet-stream\r\n",
			],
			'ssl' => [
				'verify_peer' => true,
				'verify_peer_name' => true,
			],
		]);
		$handle = @fopen($current, 'rb', false, $context);
		if ($handle === false) {
			throw new RuntimeException('download failed');
		}
		$status = 0;
		$location = '';
		foreach ($http_response_header ?? [] as $header) {
			if (preg_match('#^HTTP/\S+\s+(\d+)#', $header, $match)) {
				$status = (int) $match[1];
				$location = '';
			} elseif (stripos($header, 'Location:') === 0) {
				$location = trim(substr($header, 9));
			}
		}
		if ($status >= 300 && $status < 400) {
			fclose($handle);
			if ($location === '') {
				throw new RuntimeException('redirect without a location');
			}
			$next = flx_setup_resolve_location($current, $location);
			if ($next === '' || !flx_setup_https_url($next)) {
				throw new RuntimeException('redirect is not https');
			}
			$current = $next;
			continue;
		}
		if ($status !== 200) {
			fclose($handle);
			throw new RuntimeException('HTTP ' . $status);
		}
		$length = 0;
		foreach ($http_response_header ?? [] as $header) {
			if (stripos($header, 'Content-Length:') === 0) {
				$length = (int) trim(substr($header, 15));
			}
		}
		if ($length > $maxBytes) {
			fclose($handle);
			throw new RuntimeException('archive exceeds the size cap');
		}
		$out = fopen($dest, 'wb');
		if ($out === false) {
			fclose($handle);
			throw new RuntimeException('could not store the archive');
		}
		$written = 0;
		while (!feof($handle)) {
			$chunk = fread($handle, 8192);
			if ($chunk === false) {
				fclose($handle);
				fclose($out);
				throw new RuntimeException('download failed');
			}
			if ($chunk === '') {
				break;
			}
			$written += strlen($chunk);
			if ($written > $maxBytes) {
				fclose($handle);
				fclose($out);
				throw new RuntimeException('archive exceeds the size cap');
			}
			if (fwrite($out, $chunk) === false) {
				fclose($handle);
				fclose($out);
				throw new RuntimeException('could not store the archive');
			}
		}
		fclose($handle);
		fclose($out);
		return;
	}
	throw new RuntimeException('too many redirects');
}

/** Signature check is on unless FLUXWP_SETUP_SIGNATURE=off. */
function flx_setup_signature_on(): bool {
	return strtolower(trim((string) getenv('FLUXWP_SETUP_SIGNATURE'))) !== 'off';
}

/** Version from the plugin header inside the zip; '' when it cannot be read. */
function flx_setup_zip_version(string $zipPath): string {
	$zip = new ZipArchive();
	if ($zip->open($zipPath) !== true) {
		return '';
	}
	$stream = $zip->getStream('flx-setup/flx-setup.php');
	$head = is_resource($stream) ? (string) fread($stream, 8192) : '';
	if (is_resource($stream)) {
		fclose($stream);
	}
	$zip->close();
	if (!preg_match('/^[ \t\/*#@]*Version:[ \t]*(\S+)[ \t]*\r?$/mi', $head, $match)) {
		return '';
	}
	return preg_match('/^[0-9][0-9A-Za-z.+-]*$/D', $match[1]) ? $match[1] : '';
}

/**
 * Signature address for a zip address.
 * null: not an official source, no signature needed. '': official source but not in the signed form
 * (other path, port, another package, a version that is not the one inside the zip), refused.
 */
function flx_setup_signature_url(string $url, string $version): ?string {
	$parts = parse_url($url);
	if (!is_array($parts)) {
		return null;
	}
	$host = rtrim(strtolower((string) ($parts['host'] ?? '')), '.');
	$path = (string) ($parts['path'] ?? '');
	$github = $host === 'github.com' && preg_match('#^/' . FLX_SETUP_GITHUB_OWNER . '/#i', $path);
	if ($host !== FLX_SETUP_UPDATER_HOST && !$github) {
		return null;
	}
	if (strtolower((string) ($parts['scheme'] ?? '')) !== 'https' || isset($parts['port']) || isset($parts['user']) || $version === '') {
		return '';
	}
	if ($host === FLX_SETUP_UPDATER_HOST) {
		if (!preg_match('#^/v1/download/flx-setup/(latest|[0-9][0-9A-Za-z.+-]*)\.zip$#D', $path, $match)) {
			return '';
		}
		if ($match[1] !== 'latest' && $match[1] !== $version) {
			return '';
		}
		return 'https://' . FLX_SETUP_UPDATER_HOST . '/v1/download/flx-setup/' . $version . '.zip.sig';
	}
	if (!preg_match('#^/[^/]+/[^/]+/releases/download/flx-setup-v([0-9][0-9A-Za-z.+-]*)/flx-setup\.zip$#D', $path, $match) || $match[1] !== $version) {
		return '';
	}
	return 'https://github.com' . $path . '.sig';
}

/** Signature file + version + zip hash against the trusted keys. */
function flx_setup_verify_signature(string $sigJson, string $version, string $zipHash, array $keys): bool {
	if (!function_exists('sodium_crypto_sign_verify_detached')) {
		return false;
	}
	$data = json_decode(trim($sigJson), true);
	if (!is_array($data) || ($data['v'] ?? null) !== 1 || !is_string($data['kid'] ?? null) || !is_string($data['sig'] ?? null)) {
		return false;
	}
	$sig = base64_decode($data['sig'], true);
	$key = isset($keys[$data['kid']]) ? base64_decode((string) $keys[$data['kid']], true) : false;
	if ($sig === false || strlen($sig) !== SODIUM_CRYPTO_SIGN_BYTES || $key === false || strlen($key) !== SODIUM_CRYPTO_SIGN_PUBLICKEYBYTES) {
		return false;
	}
	if (!preg_match('/^[a-f0-9]{64}$/D', $zipHash)) {
		return false;
	}
	try {
		return sodium_crypto_sign_verify_detached($sig, "flx-sig/1\nflx-setup\n" . $version . "\n" . $zipHash, $key);
	} catch (Throwable $e) {
		return false;
	}
}

/** Signature file body from its address (small, https only; GitHub redirects to its asset host). */
function flx_setup_fetch_signature(string $url): string {
	$tmp = tempnam(sys_get_temp_dir(), 'flxsig');
	if ($tmp === false) {
		throw new RuntimeException('could not store the signature');
	}
	try {
		$redirects = strtolower((string) parse_url($url, PHP_URL_HOST)) === 'github.com' ? 3 : 0;
		flx_setup_download($url, $tmp, FLX_SETUP_SIG_MAX_BYTES, $redirects);
		$body = (string) file_get_contents($tmp);
	} finally {
		if (is_file($tmp)) {
			unlink($tmp);
		}
	}
	return $body;
}

/**
 * Refuses a zip from an official source unless its release signature verifies. Runs before extraction.
 * $fetch and $keys are for tests (default: flx_setup_fetch_signature, FLX_SETUP_KEYS).
 */
function flx_setup_check_signature(string $url, string $zipPath, ?callable $fetch = null, ?array $keys = null): void {
	if (!flx_setup_signature_on() || flx_setup_signature_url($url, '0') === null) {
		return;
	}
	if (!function_exists('sodium_crypto_sign_verify_detached')) {
		throw new RuntimeException('the sodium extension is missing, the signature cannot be checked');
	}
	$version = flx_setup_zip_version($zipPath);
	if ($version === '') {
		throw new RuntimeException('could not read the Flux Setup version from the archive');
	}
	if (version_compare($version, FLX_SETUP_MIN_VERSION, '<')) {
		throw new RuntimeException("Flux Setup $version is older than the first signed release");
	}
	$sigUrl = (string) flx_setup_signature_url($url, $version);
	if ($sigUrl === '') {
		throw new RuntimeException('the official address is not in the signed form');
	}
	$hash = hash_file('sha256', $zipPath);
	try {
		$body = $fetch !== null ? (string) $fetch($sigUrl) : flx_setup_fetch_signature($sigUrl);
	} catch (Throwable $e) {
		throw new RuntimeException("signature for $version could not be downloaded (" . $e->getMessage() . ')');
	}
	if (!is_string($hash) || !flx_setup_verify_signature($body, $version, $hash, $keys ?? FLX_SETUP_KEYS)) {
		throw new RuntimeException("the FluxWP signature of Flux Setup $version does not match the archive");
	}
}

function flx_setup_zip_name_ok(string $name): bool {
	if ($name === '' || str_contains($name, "\0") || str_contains($name, '\\')) {
		return false;
	}
	if ($name[0] === '/' || preg_match('#^[A-Za-z]:#', $name) || str_contains($name, ':')) {
		return false;
	}
	if ($name !== 'flx-setup/' && !str_starts_with($name, 'flx-setup/')) {
		return false;
	}
	foreach (explode('/', $name) as $part) {
		if ($part === '..') {
			return false;
		}
	}
	return true;
}

function flx_setup_install_zip(string $zipPath, string $pluginDir, string $pin): void {
	if ($pin !== '' && !preg_match('/^[a-f0-9]{64}$/', $pin)) {
		throw new RuntimeException('FLUXWP_SETUP_SHA256 must be 64 hex characters');
	}
	$actual = hash_file('sha256', $zipPath);
	if ($actual === false) {
		throw new RuntimeException('could not hash the archive');
	}
	if ($pin !== '' && !hash_equals($pin, $actual)) {
		throw new RuntimeException('SHA-256 does not match FLUXWP_SETUP_SHA256');
	}
	$zip = new ZipArchive();
	if ($zip->open($zipPath) !== true) {
		throw new RuntimeException('not a zip archive');
	}
	$hasMain = false;
	$uncompressed = 0;
	$count = $zip->numFiles;
	if ($count < 1 || $count > FLX_SETUP_MAX_ENTRIES) {
		$zip->close();
		throw new RuntimeException('zip entry count is not allowed');
	}
	for ($i = 0; $i < $count; $i++) {
		$name = $zip->getNameIndex($i);
		$stat = $zip->statIndex($i);
		if (!is_string($name) || !is_array($stat) || !flx_setup_zip_name_ok($name)) {
			$zip->close();
			throw new RuntimeException('zip entry path is not allowed');
		}
		$opsys = 0;
		$attr = 0;
		if (!$zip->getExternalAttributesIndex($i, $opsys, $attr)) {
			$attr = (int) ($stat['external_attributes'] ?? 0);
		}
		$mode = ($attr >> 16) & 0170000;
		if ($mode === 0120000) {
			$zip->close();
			throw new RuntimeException('zip symlink is not allowed');
		}
		$uncompressed += (int) $stat['size'];
		if ($uncompressed > FLX_SETUP_MAX_UNCOMPRESSED) {
			$zip->close();
			throw new RuntimeException('uncompressed zip exceeds the size cap');
		}
		if ($name === 'flx-setup/flx-setup.php' && (int) $stat['size'] > 0) {
			$hasMain = true;
		}
	}
	if (!$hasMain) {
		$zip->close();
		throw new RuntimeException('flx-setup/flx-setup.php is missing');
	}
	$stage = $pluginDir . '/.flx-setup-stage-' . bin2hex(random_bytes(4));
	if (!mkdir($stage, 0700)) {
		$zip->close();
		throw new RuntimeException('could not prepare the plugin directory');
	}
	$extracted = $zip->extractTo($stage);
	$zip->close();
	if ($extracted !== true || !is_file($stage . '/flx-setup/flx-setup.php') || flx_setup_tree_has_link($stage)) {
		flx_setup_remove_tree($stage);
		throw new RuntimeException('could not extract the archive');
	}
	$final = $pluginDir . '/flx-setup';
	if (file_exists($final)) {
		flx_setup_remove_tree($stage);
		throw new RuntimeException('flx-setup is already present');
	}
	if (!rename($stage . '/flx-setup', $final)) {
		flx_setup_remove_tree($stage);
		throw new RuntimeException('could not install the plugin');
	}
	flx_setup_remove_tree($stage);
}

function flx_setup_tree_has_link(string $dir): bool {
	if (is_link($dir)) {
		return true;
	}
	if (!is_dir($dir)) {
		return false;
	}
	$items = scandir($dir);
	if ($items === false) {
		return true;
	}
	foreach ($items as $item) {
		if ($item === '.' || $item === '..') {
			continue;
		}
		$path = $dir . '/' . $item;
		if (is_link($path) || (is_dir($path) && flx_setup_tree_has_link($path))) {
			return true;
		}
	}
	return false;
}

function flx_setup_remove_tree(string $dir): void {
	if (is_link($dir) || !is_dir($dir)) {
		return;
	}
	$items = scandir($dir);
	if ($items === false) {
		return;
	}
	foreach ($items as $item) {
		if ($item === '.' || $item === '..') {
			continue;
		}
		$path = $dir . '/' . $item;
		if (is_link($path) || !is_dir($path)) {
			unlink($path);
			continue;
		}
		flx_setup_remove_tree($path);
	}
	rmdir($dir);
}

function flx_setup_github_url(): string {
	$context = stream_context_create([
		'http' => [
			'timeout' => 15,
			'follow_location' => 0,
			'max_redirects' => 0,
			'ignore_errors' => true,
			'header' => "User-Agent: fluxwp-docker\r\nAccept: application/vnd.github+json\r\n",
		],
	]);
	$body = @file_get_contents('https://api.github.com/repos/FluxWP/FluxWP/releases?per_page=100', false, $context);
	$status = 0;
	foreach ($http_response_header ?? [] as $header) {
		if (preg_match('#^HTTP/\S+\s+(\d+)#', $header, $match)) {
			$status = (int) $match[1];
		}
	}
	if ($status !== 200 || !is_string($body)) {
		return '';
	}
	$releases = json_decode($body, true);
	if (!is_array($releases)) {
		return '';
	}
	foreach ($releases as $release) {
		if (!is_array($release) || !empty($release['draft']) || !empty($release['prerelease'])) {
			continue;
		}
		if (!str_starts_with((string) ($release['tag_name'] ?? ''), 'flx-setup-v')) {
			continue;
		}
		foreach ($release['assets'] ?? [] as $asset) {
			if (is_array($asset) && ($asset['name'] ?? '') === 'flx-setup.zip') {
				$url = (string) ($asset['browser_download_url'] ?? '');
				return flx_setup_https_url($url) ? $url : '';
			}
		}
	}
	return '';
}

function flx_setup_pin(): string {
	$pin = strtolower(trim((string) getenv('FLUXWP_SETUP_SHA256')));
	if ($pin === '') {
		return '';
	}
	if (!preg_match('/^[a-f0-9]{64}$/', $pin)) {
		flx_setup_fail('FLUXWP_SETUP_SHA256 must be 64 hex characters');
	}
	return $pin;
}

function flx_setup_try(string $url, string $dir, string $pin): void {
	$tmp = tempnam(sys_get_temp_dir(), 'flx');
	if ($tmp === false) {
		throw new RuntimeException('could not store the archive');
	}
	try {
		flx_setup_download($url, $tmp);
		flx_setup_check_signature($url, $tmp);
		flx_setup_install_zip($tmp, $dir, $pin);
	} catch (Throwable $e) {
		if (is_file($tmp)) {
			unlink($tmp);
		}
		throw $e;
	}
	unlink($tmp);
	fwrite(STDERR, "Flux Setup: installed from $url\n");
}

function flx_setup_main(): void {
	$dir = (string) getenv('FLX_DIR');
	if ($dir === '' || !is_dir($dir)) {
		flx_setup_fail('plugin directory is missing');
	}
	$pin = flx_setup_pin();
	$explicit = trim((string) getenv('FLUXWP_SETUP_URL'));
	if ($explicit !== '') {
		if (!flx_setup_https_url($explicit)) {
			flx_setup_fail('FLUXWP_SETUP_URL must be https');
		}
		try {
			flx_setup_try($explicit, $dir, $pin);
		} catch (Throwable $e) {
			flx_setup_fail($e->getMessage());
		}
		exit(0);
	}
	try {
		flx_setup_try(FLX_SETUP_UPDATER, $dir, $pin);
		exit(0);
	} catch (Throwable $e) {
		$updaterError = $e->getMessage();
	}
	$github = flx_setup_github_url();
	if ($github === '') {
		flx_setup_fail($updaterError);
	}
	try {
		flx_setup_try($github, $dir, $pin);
	} catch (Throwable $e) {
		flx_setup_fail($e->getMessage());
	}
	exit(0);
}

if (realpath($_SERVER['SCRIPT_FILENAME'] ?? '') === __FILE__) {
	flx_setup_main();
}
