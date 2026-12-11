// Copies the manifest and every file it references into a clean output
// directory. All validation happens before the output root is touched, so a
// failed build leaves any previous output intact.
//
// Usage: node scripts/build-extension.js <source-root> <output-root>
import fs from 'node:fs';
import path from 'node:path';

/**
 * @typedef {object} ExtensionManifest The subset of manifest.json the build
 *   reads.
 * @property {{ service_worker: string }} background
 * @property {{ js: string[], css: string[] }[]} content_scripts
 * @property {{ resources: string[] }[]} web_accessible_resources
 * @property {Record<string, string>} icons
 * @property {{ default_icon: Record<string, string> }} action
 */

/**
 * @param {string} pathName
 * @param {string} expectation
 * @returns {never}
 */
function invalidManifest(pathName, expectation) {
  throw new Error(`Invalid extension manifest: ${pathName} must be ${expectation}`);
}

/**
 * @param {unknown} value
 * @param {string} pathName
 * @returns {Record<string, any>}
 */
function requireObject(value, pathName) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalidManifest(pathName, 'an object');
  }
  return /** @type {Record<string, any>} */ (value);
}

/**
 * @param {unknown} value
 * @param {string} pathName
 * @returns {unknown[]}
 */
function requireArray(value, pathName) {
  if (!Array.isArray(value)) invalidManifest(pathName, 'an array');
  return value;
}

/**
 * @param {unknown} value
 * @param {string} pathName
 * @returns {string}
 */
function requireString(value, pathName) {
  if (typeof value !== 'string' || value.length === 0) {
    invalidManifest(pathName, 'a non-empty string');
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} pathName
 * @returns {string[]}
 */
function requireStringArray(value, pathName) {
  return requireArray(value, pathName)
    .map((entry, index) => requireString(entry, `${pathName}[${index}]`));
}

/**
 * @param {unknown} value
 * @param {string} pathName
 * @returns {Record<string, string>}
 */
function requireStringMap(value, pathName) {
  if (value === undefined) return {};
  const map = requireObject(value, pathName);
  return Object.fromEntries(
    Object.entries(map).map(([key, entry]) => [
      key,
      requireString(entry, `${pathName}.${key}`),
    ]),
  );
}

/**
 * Validates the parts of the manifest the build depends on and returns just
 * those parts.
 *
 * @param {unknown} value Parsed manifest JSON.
 * @returns {ExtensionManifest}
 */
function validateManifestShape(value) {
  const manifest = requireObject(value, 'root');
  const background = requireObject(manifest.background, 'background');
  const contentScripts = requireArray(manifest.content_scripts, 'content_scripts');
  const webAccessibleResources = requireArray(
    manifest.web_accessible_resources,
    'web_accessible_resources',
  );

  return {
    background: {
      service_worker: requireString(background.service_worker, 'background.service_worker'),
    },
    content_scripts: contentScripts.map((entry, index) => {
      const pathName = `content_scripts[${index}]`;
      const contentScript = requireObject(entry, pathName);
      return {
        js: requireStringArray(contentScript.js, `${pathName}.js`),
        css: contentScript.css === undefined
          ? []
          : requireStringArray(contentScript.css, `${pathName}.css`),
      };
    }),
    web_accessible_resources: webAccessibleResources.map((entry, index) => {
      const pathName = `web_accessible_resources[${index}]`;
      const webAccessibleResource = requireObject(entry, pathName);
      return {
        resources: requireStringArray(webAccessibleResource.resources, `${pathName}.resources`),
      };
    }),
    icons: requireStringMap(manifest.icons, 'icons'),
    action: {
      default_icon: requireStringMap(
        manifest.action === undefined
          ? undefined
          : requireObject(manifest.action, 'action').default_icon,
        'action.default_icon',
      ),
    },
  };
}

/**
 * @param {ExtensionManifest} manifest
 * @returns {string[]} Every referenced file, without duplicates.
 */
function getManifestResources(manifest) {
  return [...new Set([
    manifest.background.service_worker,
    ...manifest.content_scripts.flatMap(({ js, css }) => [...js, ...css]),
    ...manifest.web_accessible_resources.flatMap(({ resources }) => resources),
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon),
  ])];
}

/**
 * @param {string} root
 * @param {string} target
 * @returns {boolean} Whether `target` is `root` itself or lies below it.
 */
function isWithin(root, target) {
  const relative = path.relative(root, target);
  if (relative === '') return true;
  const escapesRoot = relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative);
  return !escapesRoot;
}

/**
 * @param {string} root
 * @param {string} resource Manifest-relative resource path.
 * @returns {string}
 */
function resolveResource(root, resource) {
  const resolved = path.resolve(root, resource);
  if (!isWithin(root, resolved)) {
    throw new Error(`Extension resource escapes project root: ${resource}`);
  }
  return resolved;
}

/**
 * @param {string} filePath
 * @returns {boolean}
 */
function isFile(filePath) {
  return fs.statSync(filePath, { throwIfNoEntry: false })?.isFile() ?? false;
}

/**
 * Resolves a resource to its real path, rejecting missing files and symbolic
 * links that point outside the source root.
 *
 * @param {string} sourceRoot Real path of the source root.
 * @param {string} resource
 * @returns {string}
 */
function validateResource(sourceRoot, resource) {
  const source = resolveResource(sourceRoot, resource);
  if (!isFile(source)) {
    throw new Error(`Missing extension resource: ${resource}`);
  }
  const realSource = fs.realpathSync(source);
  if (!isWithin(sourceRoot, realSource)) {
    throw new Error(`Extension resource escapes project root: ${resource}`);
  }
  return realSource;
}

/**
 * @param {string} sourceRoot Real path of the source root.
 * @returns {string} Real path of manifest.json.
 */
function validateManifest(sourceRoot) {
  const manifestPath = path.join(sourceRoot, 'manifest.json');
  if (!isFile(manifestPath)) {
    throw new Error('Missing extension manifest');
  }
  const realManifestPath = fs.realpathSync(manifestPath);
  if (!isWithin(sourceRoot, realManifestPath)) {
    throw new Error('Extension manifest escapes project root');
  }
  return realManifestPath;
}

/**
 * @param {string} manifestPath
 * @returns {ExtensionManifest}
 */
function readManifest(manifestPath) {
  const json = fs.readFileSync(manifestPath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error('Invalid extension manifest: expected valid JSON');
    }
    throw error;
  }
  return validateManifestShape(parsed);
}

/**
 * @param {string} realOutputRoot
 * @param {string} source
 * @param {string} message
 */
function rejectOutputOverlap(realOutputRoot, source, message) {
  if (isWithin(realOutputRoot, source)) {
    throw new Error(message);
  }
}

/**
 * Like `fs.realpathSync`, but also accepts paths that do not exist yet by
 * resolving their deepest existing ancestor.
 *
 * @param {string} target
 * @returns {string}
 */
function resolveRealPath(target) {
  let existingPath = path.resolve(target);
  const missingSegments = [];
  while (!fs.statSync(existingPath, { throwIfNoEntry: false })) {
    const parent = path.dirname(existingPath);
    if (parent === existingPath) {
      throw new Error(`Unable to resolve path: ${target}`);
    }
    missingSegments.unshift(path.basename(existingPath));
    existingPath = parent;
  }
  return path.join(fs.realpathSync(existingPath), ...missingSegments);
}

/**
 * Accepts a missing output root or an existing real directory.
 *
 * @param {string} outputRoot
 */
function validateOutputRoot(outputRoot) {
  const output = fs.lstatSync(outputRoot, { throwIfNoEntry: false });
  if (!output) return;
  if (output.isSymbolicLink()) {
    throw new Error('Output root must not be a symbolic link');
  }
  if (!output.isDirectory()) {
    throw new Error('Output root must be a directory');
  }
}

/**
 * @param {string | undefined} sourceArgument
 * @param {string | undefined} outputArgument
 */
function buildExtension(sourceArgument, outputArgument) {
  if (!sourceArgument || !outputArgument) {
    throw new Error('Usage: node scripts/build-extension.js <source-root> <output-root>');
  }
  const sourceRoot = fs.realpathSync(sourceArgument);
  const outputRoot = path.resolve(outputArgument);
  validateOutputRoot(outputRoot);
  const realOutputRoot = resolveRealPath(outputRoot);
  if (sourceRoot === realOutputRoot) {
    throw new Error('Output root must differ from source root');
  }
  if (isWithin(realOutputRoot, sourceRoot)) {
    throw new Error('Output root must not contain source root');
  }

  const manifestPath = validateManifest(sourceRoot);
  rejectOutputOverlap(realOutputRoot, manifestPath, 'Extension manifest overlaps output root');
  const manifest = readManifest(manifestPath);

  // Validate every resource before checking any for overlap, and read them
  // all before deleting the previous output.
  const resolvedResources = getManifestResources(manifest).map((resource) => ({
    resource,
    source: validateResource(sourceRoot, resource),
  }));
  for (const { resource, source } of resolvedResources) {
    rejectOutputOverlap(realOutputRoot, source, `Extension resource overlaps output root: ${resource}`);
  }
  const preparedResources = resolvedResources.map(({ resource, source }) => ({
    resource,
    contents: fs.readFileSync(source),
  }));

  fs.rmSync(outputRoot, { recursive: true, force: true });
  fs.mkdirSync(outputRoot, { recursive: true });
  fs.copyFileSync(manifestPath, path.join(outputRoot, 'manifest.json'));
  for (const { resource, contents } of preparedResources) {
    const destination = resolveResource(outputRoot, resource);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, contents);
  }
}

try {
  buildExtension(process.argv[2], process.argv[3]);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
