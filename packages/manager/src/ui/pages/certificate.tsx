import { Layout } from "../layout.js";

const FILE = "app-toolchest-ca.crt";

export function CertificatePage({ fingerprint, expires, url }: { fingerprint: string; expires: Date; url: string }) {
  return (
    <Layout title="Certificate">
      <section class="card">
        <h1>Trust this server</h1>
        <p>
          App Toolchest signs its own HTTPS certificates. Until a device trusts the authority behind them, its browser warns
          about every page here. You do this once per device.
        </p>
        <p>
          <a href="/ca.crt">Download the certificate</a> <span class="muted">or fetch it from {url}</span>
        </p>
        <p>Check its SHA-256 fingerprint against the one the installer printed on the server:</p>
        <pre>{fingerprint.match(/.{1,48}/g)?.join("\n")}</pre>
        <p class="muted">Valid until {expires.toISOString().slice(0, 10)}.</p>
      </section>

      <section class="card">
        <h2>Linux</h2>
        <p>Fedora, Rocky Linux and Arch:</p>
        <pre>{`sudo trust anchor ${FILE}`}</pre>
        <p>Debian and Ubuntu:</p>
        <pre>{`sudo cp ${FILE} /usr/local/share/ca-certificates/ && sudo update-ca-certificates`}</pre>
        <p class="muted">
          On Debian and Ubuntu, Chrome keeps its own list: open its settings, search for “certificates”, and import the file
          as a trusted authority.
        </p>

        <h2>macOS</h2>
        <p>
          Open the file, which adds it to Keychain Access. Double-click it there, open <b>Trust</b>, and choose{" "}
          <b>Always Trust</b>.
        </p>

        <h2>Windows</h2>
        <p>
          Open the file and choose <b>Install Certificate</b>, <b>Current User</b>, then place it in{" "}
          <b>Trusted Root Certification Authorities</b>.
        </p>

        <h2>iPhone and iPad</h2>
        <p>
          Open the download in Safari and allow the profile. Install it in <b>Settings → General → VPN &amp; Device Management</b>,
          then turn it on in <b>Settings → General → About → Certificate Trust Settings</b>.
        </p>

        <h2>Android</h2>
        <p>
          Download the file, then search the settings for <b>CA certificate</b> and install it from there.
        </p>

        <h2>Firefox</h2>
        <p>
          If Firefox still warns, open <b>Settings → Privacy &amp; Security → View Certificates → Authorities</b> and import the
          file.
        </p>
      </section>
    </Layout>
  );
}
