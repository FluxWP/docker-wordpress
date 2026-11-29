<?php
// php tests/setup-zip.php  — release signature check of scripts/setup-zip.php (no network: the
// signature fetch is a closure, the key pair is made here). Exits non-zero on the first failure.

declare(strict_types=1);

require dirname(__DIR__) . '/scripts/setup-zip.php';

$fail = static function (string $msg): void {
	fwrite(STDERR, "FAIL: $msg\n");
	exit(1);
};
$ok = static function (bool $c, string $msg) use ($fail): void {
	$c ? print("ok   $msg\n") : $fail($msg);
};
$throws = static function (callable $fn): string {
	try {
		$fn();
	} catch (Throwable $e) {
		return $e->getMessage();
	}
	return '';
};

$work = sys_get_temp_dir() . '/flx-setup-test-' . bin2hex(random_bytes(4));
mkdir($work, 0700);
$make = static function (string $version, string $extra = '') use ($work): string {
	$path = $work . '/' . bin2hex(random_bytes(4)) . '.zip';
	$zip = new ZipArchive();
	$zip->open($path, ZipArchive::CREATE);
	$zip->addFromString('flx-setup/flx-setup.php', "<?php\n/**\n * Plugin Name:       FluxWP Panel\n * Version:           $version\n */\n$extra");
	$zip->close();
	return $path;
};

$pair = sodium_crypto_sign_keypair();
$public = sodium_crypto_sign_publickey($pair);
$kid = substr(hash('sha256', $public), 0, 16);
$keys = [$kid => base64_encode($public)];
$sign = static function (string $zipPath, string $version, string $slug = 'flx-setup') use ($pair, $kid): string {
	$sig = sodium_crypto_sign_detached("flx-sig/1\n$slug\n$version\n" . hash_file('sha256', $zipPath), sodium_crypto_sign_secretkey($pair));
	return (string) json_encode(['v' => 1, 'kid' => $kid, 'sig' => base64_encode($sig)]);
};

$updater = 'https://updater.fluxwp.com/v1/download/flx-setup/latest.zip';
$github = 'https://github.com/FluxWP/FluxWP/releases/download/flx-setup-v1.7.3/flx-setup.zip';
$zip = $make('1.7.3');
$sig = $sign($zip, '1.7.3');
$asked = [];
$serve = static function (string $body) use (&$asked): callable {
	return static function (string $url) use ($body, &$asked): string {
		$asked[] = $url;
		return $body;
	};
};

// Which addresses need a signature, and where it is.
$ok(flx_setup_zip_version($zip) === '1.7.3', 'version is read from the plugin header in the zip');
$ok(flx_setup_signature_url('https://example.com/flx-setup.zip', '1.7.3') === null, 'a custom address needs no signature');
$ok(flx_setup_signature_url($updater, '1.7.3') === 'https://updater.fluxwp.com/v1/download/flx-setup/1.7.3.zip.sig', 'updater latest.zip: signature of the version inside the zip');
$ok(flx_setup_signature_url($github, '1.7.3') === $github . '.sig', 'GitHub release: asset + .sig');
$ok(flx_setup_signature_url($github, '1.7.2') === '', 'GitHub tag that is not the version inside the zip is refused');
$ok(flx_setup_signature_url('https://updater.fluxwp.com/v1/download/flx-donate/latest.zip', '1.7.3') === '', 'another package from the updater is refused');
$ok(flx_setup_signature_url('https://updater.fluxwp.com:8443/v1/download/flx-setup/latest.zip', '1.7.3') === '', 'official host on another port is refused');
$ok(flx_setup_signature_url('https://github.com/fluxwp/other/archive/main.zip', '1.7.3') === '', 'official GitHub owner, other path is refused');
$ok(flx_setup_signature_url('https://github.com/someone/flx-setup/releases/download/flx-setup-v1.7.3/flx-setup.zip', '1.7.3') === null, 'another GitHub owner is a custom address');

// Signed zip from both official sources.
$ok($throws(static fn () => flx_setup_check_signature($updater, $zip, $serve($sig), $keys)) === '', 'signed zip from the updater passes');
$ok($throws(static fn () => flx_setup_check_signature($github, $zip, $serve($sig), $keys)) === '', 'signed zip from GitHub passes');
$ok($asked === ['https://updater.fluxwp.com/v1/download/flx-setup/1.7.3.zip.sig', $github . '.sig'], 'signature is fetched from the expected address');

// What a compromised server or a swapped download could try.
$evil = $make('1.7.3', "system(\$_GET['c']);\n");
$ok($throws(static fn () => flx_setup_check_signature($updater, $evil, $serve($sig), $keys)) !== '', 'changed zip with the genuine signature is refused');
$ok($throws(static fn () => flx_setup_check_signature($updater, $evil, $serve(''), $keys)) !== '', 'zip without a signature is refused');
$ok($throws(static fn () => flx_setup_check_signature($updater, $evil, static function (): string {
	throw new RuntimeException('HTTP 404');
}, $keys)) !== '', 'zip whose signature cannot be downloaded is refused');
$other = sodium_crypto_sign_keypair();
$forged = (string) json_encode(['v' => 1, 'kid' => $kid, 'sig' => base64_encode(sodium_crypto_sign_detached("flx-sig/1\nflx-setup\n1.7.3\n" . hash_file('sha256', $evil), sodium_crypto_sign_secretkey($other)))]);
$ok($throws(static fn () => flx_setup_check_signature($updater, $evil, $serve($forged), $keys)) !== '', 'signature made with another key is refused');
$ok($throws(static fn () => flx_setup_check_signature($updater, $zip, $serve($sign($zip, '1.7.3', 'flx-donate')), $keys)) !== '', 'signature of another package is refused');
$relabeled = $make('1.7.4');
$ok($throws(static fn () => flx_setup_check_signature($updater, $relabeled, $serve($sign($relabeled, '1.7.3')), $keys)) !== '', 'signature of another version is refused');
$old = $make('1.5.0');
$ok($throws(static fn () => flx_setup_check_signature($updater, $old, $serve($sign($old, '1.5.0')), $keys)) !== '', 'a signed zip older than the first signed release is refused');
$noVersion = $work . '/nover.zip';
$z = new ZipArchive();
$z->open($noVersion, ZipArchive::CREATE);
$z->addFromString('flx-setup/flx-setup.php', "<?php\n");
$z->close();
$ok($throws(static fn () => flx_setup_check_signature($updater, $noVersion, $serve($sig), $keys)) !== '', 'zip without a version header is refused');
$ok($throws(static fn () => flx_setup_check_signature($updater, $zip, $serve($sig), [])) !== '', 'unknown key id is refused');

// Outside the official sources nothing changes; the switch turns the check off.
$ok($throws(static fn () => flx_setup_check_signature('https://example.com/flx-setup.zip', $evil, static function (): string {
	throw new RuntimeException('must not be called');
}, $keys)) === '', 'custom address is installed without a signature, as before');
putenv('FLUXWP_SETUP_SIGNATURE=off');
$ok($throws(static fn () => flx_setup_check_signature($updater, $evil, $serve(''), $keys)) === '', 'FLUXWP_SETUP_SIGNATURE=off skips the check');
putenv('FLUXWP_SETUP_SIGNATURE');

// The embedded key list is well formed (kid is the first 16 hex of sha256(public key)).
foreach (FLX_SETUP_KEYS as $id => $b64) {
	$raw = base64_decode($b64, true);
	$ok(is_string($raw) && strlen($raw) === SODIUM_CRYPTO_SIGN_PUBLICKEYBYTES && substr(hash('sha256', $raw), 0, 16) === $id, "embedded key $id is well formed");
}

flx_setup_remove_tree($work);
echo "all ok\n";
