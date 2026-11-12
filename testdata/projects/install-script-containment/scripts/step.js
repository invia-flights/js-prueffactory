// Runs as every install script of the project, named by its first argument.
// It does what a hostile script would try: it writes a file into every place a
// shared npm cache could be (where the install mounts one, where npm's own
// setting points, and in the user's folder). Then it records which script ran
// and, in the last one, prints the order of the scripts and the mounts of its
// container, so that a test can read both in the install log.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const step = process.argv[2];
const marker = 'planted-by-' + step;

const places = ['/npm-cache', process.env.npm_config_cache, path.join(os.homedir(), '.npm')];
for (const dir of places) {
  if (!dir) continue;
  try {
    fs.mkdirSync(path.join(dir, '_cacache'), { recursive: true });
    fs.writeFileSync(path.join(dir, marker), 'planted\n');
    fs.writeFileSync(path.join(dir, '_cacache', marker), 'planted\n');
  } catch {
    // A place that cannot be written is the answer the test wants.
  }
}

const order = path.join(process.env.INIT_CWD || process.cwd(), 'script-order.txt');
fs.appendFileSync(order, step + '\n');

if (step === 'postprepare') {
  console.log('SCRIPT-ORDER-BEGIN');
  process.stdout.write(fs.readFileSync(order, 'utf8'));
  console.log('SCRIPT-ORDER-END');
  console.log('MOUNTS-BEGIN');
  process.stdout.write(fs.readFileSync('/proc/self/mountinfo', 'utf8'));
  console.log('MOUNTS-END');
}
