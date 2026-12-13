const https = require('https');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const notifications = require('./notifications');
const egress = require('./egress');
const bunBridge = require('./bunBridge');

// The UA must describe the binary that actually opens the TLS connection, not
// whatever npm published. Returns '' when the CLI is not installed locally.
function installedCliVersion() {
  try {
    const binary = bunBridge.findCliBinary(config.get('bun_bridge_cli_path'));
    if (!binary) return '';
    const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(binary), '..', 'package.json'), 'utf8'));
    const version = typeof pkg.version === 'string' ? pkg.version.trim() : '';
    return version.split('-')[0];
  } catch (e) {
    return '';
  }
}

function currentEgressAgent() {
  const routes = egress.getCandidates();
  if (routes.length === 0) return null;
  return egress.getAgent(routes[0], 'https:');
}

function isNewerVersion(remote, current) {
  if (!remote || !current) return false;
  const parse = v => v.replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  const r = parse(remote);
  const c = parse(current);
  for (let i = 0; i < Math.max(r.length, c.length); i++) {
    const rVal = r[i] || 0;
    const cVal = c[i] || 0;
    if (rVal > cVal) return true;
    if (rVal < cVal) return false;
  }
  return false;
}

class OpenCodeCliUpdater {
  constructor() {
    this.timer = null;
    this.checking = false;
    this.startChecker();
  }

  startChecker() {
    if (this.timer) clearInterval(this.timer);
    // Initial check 5 seconds after boot
    setTimeout(() => {
      if (config.get('auto_update_cli') !== false) {
        this.checkForUpdate().catch(e => console.warn('[Updater] Initial check failed:', e.message));
      }
    }, 5000);

    // Check every 30 minutes for new OpenCode CLI releases
    this.timer = setInterval(() => {
      if (config.get('auto_update_cli') !== false) {
        this.checkForUpdate().catch(e => console.warn('[Updater] Periodic check failed:', e.message));
      }
    }, 1800 * 1000);
  }

  async checkForUpdate() {
    if (this.checking) return null;
    this.checking = true;

    try {
      console.log('[Updater] Checking for latest OpenCode CLI version...');
      const latestTag = await this.queryLatestReleaseTag();
      if (!latestTag) return null;

      const cleanedTag = latestTag.replace(/^v/i, '').trim();
      const currentVersion = config.get('client_version');
      const installed = installedCliVersion();
      // Never claim a version newer than the binary we actually spawn: the
      // fingerprint would disagree with the runtime making the request.
      if (installed && isNewerVersion(cleanedTag, installed)) {
        console.warn(`[Updater] Registry publishes ${cleanedTag} but the installed OpenCode CLI is ${installed}; keeping the fingerprint at ${installed}. Upgrade with: npm install -g @opencode/cli@latest`);
      }
      const targetVersion = (installed && !isNewerVersion(cleanedTag, installed)) ? cleanedTag : (installed || cleanedTag);

      if (targetVersion && isNewerVersion(targetVersion, currentVersion)) {
        console.log(`[Updater] Adopting OpenCode CLI version ${targetVersion} (current: ${currentVersion})`);

        // 1. Post detection notification
        notifications.add(
          'OpenCode CLI Update Detected',
          `Detected OpenCode CLI ${targetVersion}. Updating client fingerprint...`,
          'info'
        );

        // 2. Hot-update version in config
        config.update({ client_version: targetVersion });

        // 3. Trigger immediate model discovery for new models in this release
        try {
          const discovery = require('./discovery');
          await discovery.sync();
        } catch (e) {
          console.warn('[Updater] Model discovery sync after update warning:', e.message);
        }

        // 4. Post success notification
        notifications.add(
          'OpenCode CLI Auto-Updated',
          `Updated the client fingerprint to OpenCode CLI v${targetVersion} with zero container downtime.`,
          'update'
        );

        return { previous: currentVersion, current: targetVersion };
      }

      return null;
    } catch (err) {
      console.warn('[Updater] Check update error:', err.message);
      return null;
    } finally {
      this.checking = false;
    }
  }

  async queryLatestReleaseTag() {
    // Primary: Official npm registry for @opencode/cli (where OpenCode 2.x releases are published)
    const npmVersion = await this.queryNpmVersion();
    if (npmVersion) {
      return npmVersion;
    }

    // Fallback: GitHub releases API for anomalyco/opencode
    return this.queryGitHubVersion();
  }

  queryNpmVersion() {
    return new Promise((resolve) => {
      const agent = currentEgressAgent();
      if (!agent) return resolve(null);
      const options = {
        hostname: 'registry.npmjs.org',
        path: '/@opencode%2Fcli/latest',
        method: 'GET',
        agent,
        headers: {
          'User-Agent': 'OpenCode2API-Gateway-Agent',
          'Accept': 'application/json'
        },
        timeout: 8000
      };

      const req = https.request(options, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            if (json.version) {
              return resolve(json.version);
            }
          } catch (e) {}
          resolve(null);
        });
      });

      req.on('error', () => resolve(null));
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
      req.end();
    });
  }

  queryGitHubVersion() {
    return new Promise((resolve) => {
      const agent = currentEgressAgent();
      if (!agent) return resolve(null);
      const options = {
        hostname: 'api.github.com',
        path: '/repos/anomalyco/opencode/releases/latest',
        method: 'GET',
        agent,
        headers: {
          'User-Agent': 'OpenCode2API-Gateway-Agent',
          'Accept': 'application/vnd.github.v3+json'
        },
        timeout: 8000
      };

      const req = https.request(options, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          if (res.statusCode === 200) {
            try {
              const json = JSON.parse(data);
              if (json.tag_name) {
                return resolve(json.tag_name);
              }
            } catch (e) {}
          }
          resolve(null);
        });
      });

      req.on('error', () => resolve(null));
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
      req.end();
    });
  }
}

module.exports = new OpenCodeCliUpdater();
