const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const run = promisify(execFile);
const root = path.join(__dirname, "..");
const bundledBin = path.join(root, ".media-venv", "bin");
const searchPath = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
const options = { timeout: 8000, killSignal: "SIGKILL", maxBuffer: 65536 };
let ffmpegBinary;

function findExecutable(name, directories, override) {
  const candidates = [override, ...directories.filter(Boolean).map(dir => path.join(dir, name))];
  return candidates.filter(Boolean).find(candidate => {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  }) || "";
}

function getYtDlpCommand() {
  const override = findExecutable("yt-dlp", [], process.env.YTDLP_PATH);
  if (override) return { executable: override, args: [] };
  const bundledPython = findExecutable("python", [bundledBin]);
  if (bundledPython) return { executable: bundledPython, args: ["-m", "yt_dlp"] };
  const executable = findExecutable("yt-dlp", [
    path.join(root, ".venv", "bin"),
    process.env.HOME && path.join(process.env.HOME, ".local", "bin"),
    "/opt/render/.local/bin",
    ...searchPath
  ]);
  return executable ? { executable, args: [] } : null;
}

async function ffmpegPath() {
  if (!ffmpegBinary) {
    const systemBinary = process.env.IMAGEIO_FFMPEG_EXE || findExecutable("ffmpeg", searchPath);
    if (systemBinary) {
      ffmpegBinary = Promise.resolve(systemBinary);
      return ffmpegBinary;
    }
    const localPython = path.join(root, ".venv", "bin", "python");
    const python = process.env.PYTHON || (fs.existsSync(localPython) ? localPython : "python3");
    ffmpegBinary = run(python, [
      "-c", "import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())"
    ], options).then(({ stdout }) => stdout.trim()).catch(error => {
      ffmpegBinary = undefined;
      throw error;
    });
  }
  return ffmpegBinary;
}

async function toolVersion(name, executablePath, args, versionPattern) {
  try {
    const executable = await executablePath;
    if (!executable) throw new Error("missing executable");
    const { stdout } = await run(executable, args, options);
    const version = stdout.trim().match(versionPattern)?.[1];
    if (!version) throw new Error("invalid version");
    return version;
  } catch (error) {
    const reason = error.killed ? "probe timed out" : error.code ? `exit ${error.code}` : error.message;
    throw new Error(`${name} could not be started (${reason}). Review the media build.`);
  }
}

async function checkMediaTools({ fullExtractorCheck = false } = {}) {
  const extractorCommand = getYtDlpCommand();
  let extractorArgs = [...(extractorCommand?.args || []), "--ignore-config", "--version"];
  if (extractorCommand?.args.length && !fullExtractorCheck) {
    // Build verifies the full CLI. Read the installed module and version at boot
    // without importing yt-dlp's extractor registry on a cold runtime.
    extractorArgs = ["-c", [
      "from importlib.metadata import version",
      "from importlib.util import find_spec",
      "if find_spec('yt_dlp') is None: raise SystemExit(1)",
      "print(version('yt-dlp'))"
    ].join("\n")];
  }
  const [extractor, ffmpeg] = await Promise.all([
    toolVersion("yt-dlp", extractorCommand?.executable, extractorArgs, /^(\d+\.\d+\.\d+\S*)/),
    toolVersion("FFmpeg", ffmpegPath(), ["-version"], /^ffmpeg version\s+(\S+)/)
  ]);
  return { extractor, ffmpeg };
}

if (require.main === module) {
  checkMediaTools({ fullExtractorCheck: true }).then(({ extractor, ffmpeg }) => {
    console.log(`Media tools verified: yt-dlp ${extractor}, FFmpeg ${ffmpeg}`);
  }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { getYtDlpCommand, ffmpegPath, checkMediaTools };
