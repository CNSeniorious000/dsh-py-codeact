// Use the same host set in CI and in the pre-publish smoke test.
const version = process.argv[2]
const [cordis, schemastery] = {
  '0.2.1-rc.2': ['4.0.5', '3.18.5'],
  '0.2.2-rc.1': ['4.1.0', '3.19.0'],
  '0.2.2-rc.2': ['4.1.0', '3.19.0'],
  '0.2.3-alpha.3': ['4.2.0-alpha.2', '3.20.0-alpha.2'],
  '0.2.3-alpha.4': ['4.2.0-alpha.3', '3.20.0-alpha.3'],
  '0.3.0-rc.1': ['4.2.0', '3.20.0'],
}[version]
const pkg = await Bun.file('package.json').json(), deps = pkg.devDependencies
// Before alpha.4 both services were part of dsh-session.
if (Bun.semver.order(version, '0.2.3-alpha.4') < 0) {
  delete deps['@deepseek-ai/dsh-session-store']
  delete deps['@deepseek-ai/dsh-session-data-persisted']
}
for (const name of Object.keys(deps)) if (name.startsWith('@deepseek-ai/dsh-')) deps[name] = version
deps['@deepseek-ai/cordis'] = cordis
deps['@deepseek-ai/schemastery'] = schemastery
await Bun.write('package.json', JSON.stringify(pkg, null, 2) + '\n')
