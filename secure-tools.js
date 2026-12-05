(function (root) {
  'use strict';

  const MiB = 1024 * 1024;
  const TEXT_LIMIT = MiB;
  const FILE_LIMIT = 100 * MiB;
  const CONFIRM_LIMIT = 25 * MiB;
  const ZIP_VERSION = '2.25.0';
  const scriptURL = document.currentScript && document.currentScript.src;
  const ZIP_URL = new URL('vendor/zip-2.25.0.min.js', scriptURL || document.baseURI);
  const TEXT_PREFIX = 'STC1.PBKDF2-SHA256.600000.A256GCM';
  let zipPromise;
  let textBusy = false;
  let fileTask = null;

  const el = id => document.getElementById(id);
  const utf8 = value => new TextEncoder().encode(value);
  const decodeUTF8 = value => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value);
  const problem = message => Object.assign(new Error(message), { toolError: true });
  const show = (node, message) => { if (node) node.textContent = message; };
  const busy = (nodes, value) => nodes.forEach(node => { if (node) node.disabled = value; });
  const aborted = signal => { if (signal.aborted) throw signal.reason || new DOMException('Cancelled', 'AbortError'); };

  function cryptoAPI() {
    if (!root.crypto || !root.crypto.subtle) throw problem('当前环境不支持安全加密，请使用现代浏览器并通过 HTTPS 或 localhost 打开。');
    return root.crypto.subtle;
  }

  function passwordValue(node, encrypting) {
    const value = node ? node.value : '';
    if (!value) throw problem('请输入密码（空格也是密码的一部分）。');
    if (value.length > 1024) throw problem('密码过长，最多支持 1024 个 UTF-16 字符。');
    if (value.isWellFormed && !value.isWellFormed()) throw problem('密码包含无效 Unicode 字符，请重新输入。');
    if (encrypting && Array.from(value).length < 8) throw problem('加密密码至少需要 8 个字符，建议使用更长的随机密码。');
    return value;
  }

  function base64(bytes) {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + 8192));
    }
    return btoa(binary);
  }

  function base64url(bytes) {
    return base64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function unbase64url(value) {
    if (!value || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) throw new Error('Invalid base64url');
    const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
    const result = Uint8Array.from(binary, char => char.charCodeAt(0));
    if (base64url(result) !== value) throw new Error('Non-canonical base64url');
    return result;
  }

  async function textKey(password, salt, usage) {
    const api = cryptoAPI();
    const bytes = utf8(password);
    try {
      const material = await api.importKey('raw', bytes, 'PBKDF2', false, ['deriveKey']);
      return await api.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', iterations: 600000, salt }, material,
        { name: 'AES-GCM', length: 256 }, false, [usage]);
    } finally {
      bytes.fill(0);
    }
  }

  async function textCrypt(mode = 'encrypt') {
    if (textBusy) return;
    const input = el('crypt-text'), output = el('crypt-out'), msg = el('crypt-msg');
    const buttons = [el('crypt-encrypt'), el('crypt-decrypt')];
    if (!input || !output) return;
    output.value = '';
    textBusy = true;
    busy(buttons, true);
    let plain;
    try {
      if (mode !== 'encrypt' && mode !== 'decrypt') throw problem('未知操作，请选择加密或解密。');
      const api = cryptoAPI();
      const password = passwordValue(el('crypt-password'), mode === 'encrypt');
      const value = input.value;
      if (!value) throw problem(mode === 'encrypt' ? '请输入需要加密的文本。' : '请输入完整密文。');
      show(msg, '正在安全处理，请稍候…');
      if (mode === 'encrypt') {
        if (value.length > TEXT_LIMIT || (value.isWellFormed && !value.isWellFormed())) {
          throw problem('文本过大或含无效 Unicode 字符；明文上限为 1 MiB（UTF-8）。');
        }
        plain = utf8(value);
        if (plain.length > TEXT_LIMIT) throw problem('文本超过 1 MiB（UTF-8）上限，请缩短后重试。');
        const salt = root.crypto.getRandomValues(new Uint8Array(16));
        const iv = root.crypto.getRandomValues(new Uint8Array(12));
        const prefix = TEXT_PREFIX + '.' + base64url(salt) + '.' + base64url(iv);
        const key = await textKey(password, salt, 'encrypt');
        const encrypted = await api.encrypt({ name: 'AES-GCM', iv, additionalData: utf8(prefix), tagLength: 128 }, key, plain);
        output.value = prefix + '.' + base64url(new Uint8Array(encrypted));
        show(msg, '加密完成。请完整保存密文并妥善保管密码；遗失密码无法恢复。');
      } else {
        if (value.length > Math.ceil((TEXT_LIMIT + 16) / 3) * 4 + 128) throw problem('密文超过可处理上限（最多对应 1 MiB 明文）。');
        let salt, iv, ciphertext, prefix;
        try {
          const parts = value.split('.');
          if (parts.length !== 7 || parts.slice(0, 4).join('.') !== TEXT_PREFIX) throw new Error('Envelope');
          salt = unbase64url(parts[4]);
          iv = unbase64url(parts[5]);
          ciphertext = unbase64url(parts[6]);
          if (salt.length !== 16 || iv.length !== 12 || ciphertext.length < 16 || ciphertext.length > TEXT_LIMIT + 16) throw new Error('Length');
          prefix = parts.slice(0, 6).join('.');
        } catch {
          throw problem('密文格式错误或版本不支持；请粘贴完整的 STC1 密文，不要添加空格或换行。');
        }
        const key = await textKey(password, salt, 'decrypt');
        try {
          plain = new Uint8Array(await api.decrypt({ name: 'AES-GCM', iv, additionalData: utf8(prefix), tagLength: 128 }, key, ciphertext));
        } catch (error) {
          if (error.name === 'OperationError') throw problem('解密认证失败：密码错误或密文被篡改，未输出任何明文。');
          throw error;
        }
        try {
          output.value = decodeUTF8(plain);
        } catch {
          throw problem('密文已认证，但内容不是有效 UTF-8 文本，无法作为文本显示。');
        }
        show(msg, '解密完成，密文完整性认证通过。');
      }
    } catch (error) {
      output.value = '';
      show(msg, error.toolError ? error.message : '加密处理失败：浏览器加密能力不可用或资源不足，请重试。');
    } finally {
      if (plain) plain.fill(0);
      textBusy = false;
      busy(buttons, false);
    }
  }

  function jsonObject(bytes) {
    const value = JSON.parse(decodeUTF8(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Not an object');
    const stack = [[value, 0]];
    let count = 0;
    while (stack.length) {
      const [item, depth] = stack.pop();
      if (++count > 20000 || depth > 32) throw problem('JWT 内容过于复杂（最多 32 层、20000 个值）。');
      if (typeof item === 'number' && !Number.isFinite(item)) throw problem('JWT 包含超出可表示范围的数值。');
      if (item && typeof item === 'object') {
        for (const child of Object.values(item)) stack.push([child, depth + 1]);
      }
    }
    return value;
  }

  function jwtDecode() {
    const input = el('jwt-in'), output = el('jwt-out'), summary = el('jwt-summary'), msg = el('jwt-msg');
    show(output, '');
    show(summary, '');
    show(msg, '');
    if (!input || !output) return;
    try {
      const token = input.value;
      if (!token) throw problem('请输入 JWT。');
      if (token.length > MiB || utf8(token).length > MiB) throw problem('JWT 超过 1 MiB 上限。');
      const parts = token.split('.');
      if (parts.length !== 3 || parts.some(part => !part)) throw problem('JWT 必须是 3 段非空 base64url；不支持 JWE 或无签名 JWT。');
      const header = jsonObject(unbase64url(parts[0]));
      const payload = jsonObject(unbase64url(parts[1]));
      unbase64url(parts[2]);
      if (header.b64 === false) throw problem('不支持未编码载荷的 JWS；请输入标准 JWT。');
      if (typeof header.alg !== 'string' || !header.alg || header.alg === 'none') throw problem('JWT 缺少有效 alg，或属于不支持的无签名 JWT。');
      const dates = [];
      for (const claim of ['exp', 'iat', 'nbf']) {
        if (!Object.prototype.hasOwnProperty.call(payload, claim)) continue;
        const value = payload[claim];
        if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isFinite(new Date(value * 1000).getTime())) {
          throw problem('JWT 的 ' + claim + ' 必须是有限且可显示日期的 NumericDate（秒）。');
        }
        dates.push(claim + '：' + new Date(value * 1000).toISOString());
      }
      const now = Date.now() / 1000;
      const exp = Object.prototype.hasOwnProperty.call(payload, 'exp');
      let status = exp ? (now >= payload.exp ? '已过期（仅依据 exp 与本机时间）' : '尚未过期（仅依据 exp 与本机时间）') : '未提供 exp，无法判断是否过期';
      if (Object.prototype.hasOwnProperty.call(payload, 'nbf') && now < payload.nbf) status += '；nbf 表示尚未生效';
      if (Object.prototype.hasOwnProperty.call(payload, 'iat') && now < payload.iat) status += '；iat 位于未来';
      show(output, JSON.stringify({ header, payload }, null, 2));
      show(summary, '未验证签名，不能证明真实性，也不代表令牌可用。\n' + status + (dates.length ? '\n' + dates.join('\n') : ''));
      show(msg, '仅本地解码，不验证签名；所有声明均是不可信输入。');
    } catch (error) {
      show(output, '');
      show(summary, '');
      show(msg, error.toolError ? error.message : 'JWT 格式错误：请检查 3 段 base64url、UTF-8 和 JSON 对象格式（不允许空格、填充符或换行）。');
    }
  }

  function loadZip() {
    if (zipPromise) return zipPromise;
    zipPromise = new Promise((resolve, reject) => {
      const here = new URL(root.location.href);
      if (!['https:', 'http:', 'file:'].includes(ZIP_URL.protocol) || ZIP_URL.origin !== here.origin || ZIP_URL.protocol !== here.protocol) {
        reject(problem('ZIP 依赖必须和本页同源自托管，已阻止外部加载。'));
        return;
      }
      const script = document.createElement('script');
      script.src = ZIP_URL.href;
      script.async = true;
      if (ZIP_URL.protocol !== 'file:') {
        script.integrity = 'sha384-Tv/uK4P6eGeoQ4iu0W+HIKp3xLGXTbm3820RHTASei/15eBB5Lk5MLrpMSJb01fE';
        script.crossOrigin = 'anonymous';
      }
      const timer = setTimeout(() => finish(problem('本地 ZIP 组件加载超时，请检查 vendor 文件。')), 15000);
      function finish(error) {
        clearTimeout(timer);
        script.onload = script.onerror = null;
        if (error) {
          script.remove();
          reject(error);
        } else {
          resolve(root.zip);
        }
      }
      script.onload = () => {
        if (!root.zip || root.zip.VERSION !== ZIP_VERSION) return finish(problem('本地 ZIP 组件版本不匹配，需要官方 2.25.0 版本。'));
        root.zip.configure({ maxWorkers: 1, chunkSize: 64 * 1024, useWebWorkers: true, useCompressionStream: false, terminateWorkerTimeout: 1000 });
        finish();
      };
      script.onerror = () => finish(problem('本地 ZIP 组件加载失败，请确认 vendor/zip-2.25.0.min.js 完整且可访问。'));
      document.head.appendChild(script);
    }).catch(error => {
      zipPromise = null;
      throw error;
    });
    return zipPromise;
  }

  function withAbort(promise, signal) {
    return new Promise((resolve, reject) => {
      const cancel = () => reject(signal.reason || new DOMException('Cancelled', 'AbortError'));
      if (signal.aborted) return cancel();
      signal.addEventListener('abort', cancel, { once: true });
      promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    });
  }

  function setProgress(task, percent) {
    if (!task.progress || fileTask !== task) return;
    task.progress.max = 100;
    task.progress.value = Math.max(0, Math.min(100, percent));
  }

  function safeName(name) {
    let result = String(name || '').split(/[\\/]/).pop().replace(/[<>:"|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '_').replace(/[. ]+$/g, '');
    if (!result || result === '.' || result === '..') result = 'decrypted-file';
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(result)) result = '_' + result;
    return result;
  }

  function validAES(field) {
    const bytes = field && field.data;
    return bytes && bytes.length === 7 && [1, 2].includes(bytes[0]) && bytes[1] === 0 &&
      bytes[2] === 0x41 && bytes[3] === 0x45 && bytes[4] === 3 && field.originalCompressionMethod === 99;
  }

  async function zipPreflight(file, signal) {
    // Bound the central directory before zip.js allocates or enumerates untrusted metadata.
    const bytes = new Uint8Array(await file.slice(Math.max(0, file.size - 65557)).arrayBuffer());
    aborted(signal);
    const view = new DataView(bytes.buffer);
    let offset = -1;
    for (let i = bytes.length - 22; i >= 0; i--) {
      if (view.getUint32(i, true) === 0x06054b50 && i + 22 + view.getUint16(i + 20, true) === bytes.length) {
        if (offset !== -1) throw problem('ZIP 结束目录存在歧义，已拒绝处理。');
        offset = i;
      }
    }
    if (offset < 0) throw problem('不是完整的标准 ZIP 文件；不支持 .7z、RAR、自解压或分卷归档。');
    const disk = view.getUint16(offset + 4, true), directoryDisk = view.getUint16(offset + 6, true);
    const diskCount = view.getUint16(offset + 8, true), count = view.getUint16(offset + 10, true);
    const size = view.getUint32(offset + 12, true), start = view.getUint32(offset + 16, true);
    if (disk || directoryDisk || diskCount !== count) throw problem('不支持分卷 ZIP。');
    if (count === 65535 || size === 0xffffffff || start === 0xffffffff) throw problem('当前单文件工具不支持 ZIP64 归档。');
    if (count !== 1) throw problem('当前仅支持恰好包含 1 个普通文件的 ZIP，不支持空包、多文件或目录条目。');
    if (size > 256 * 1024) throw problem('ZIP 目录元数据过大，已按安全限额拒绝。');
    const end = file.size - bytes.length + offset;
    if (size < 46 || start < 30 || start + size !== end) throw problem('ZIP 目录边界异常或含不支持的附加数据，已拒绝处理。');
  }

  function boundedOutput(task, limit, expected) {
    const chunks = [];
    let total = 0;
    return {
      stream: new WritableStream({
        write(chunk) {
          aborted(task.controller.signal);
          total += chunk.byteLength;
          if (total > limit || (expected !== undefined && total > expected)) {
            const error = problem('实际输出超过安全限额或声明大小，已停止处理，未下载任何内容。');
            task.controller.abort(error);
            throw error;
          }
          chunks.push(chunk.slice());
        },
        abort() { chunks.forEach(chunk => chunk.fill(0)); chunks.length = 0; }
      }),
      blob(type) {
        if (expected !== undefined && total !== expected) throw problem('ZIP 实际解压大小与声明不符，已拒绝下载。');
        return new Blob(chunks, { type });
      },
      clear() {
        chunks.forEach(chunk => chunk.fill(0));
        chunks.length = 0;
      }
    };
  }

  function saveBlob(blob, name) {
    if (typeof root.downloadBlob !== 'function') throw problem('下载组件未就绪，请重新打开页面后重试。');
    root.downloadBlob(blob, name);
  }

  function zipError(error, zip, mode) {
    if (error.toolError) return error.message;
    const message = error.message;
    const is = (...keys) => zip && keys.some(key => zip[key] && zip[key] === message);
    if (is('ERR_INVALID_PASSWORD')) return '密码错误（或密码校验字段已损坏），未输出任何明文。';
    if (is('ERR_INVALID_AUTHENTICATION_CODE', 'ERR_INVALID_SIGNATURE', 'ERR_INVALID_CRC32')) return 'ZIP 完整性认证失败：文件可能被篡改、损坏或密码不正确，未输出任何明文。';
    if (is('ERR_UNSUPPORTED_ENCRYPTION', 'ERR_ENCRYPTED', 'ERR_ENCRYPTED_CENTRAL_DIRECTORY')) return '不支持该 ZIP 加密方式；仅支持 WinZip AES-256 AE-1/AE-2。';
    if (is('ERR_UNSUPPORTED_COMPRESSION')) return '不支持该 ZIP 压缩算法；仅支持 Store、Deflate、Deflate64。';
    if (is('ERR_UNSAFE_FILENAME')) return 'ZIP 含不安全路径或文件名，已拒绝提取。';
    if (is('ERR_WORKER_STARTUP_TIMEOUT', 'ERR_UNSUPPORTED_CRYPTO_API')) return '浏览器加密或 Worker 不可用，请在现代浏览器通过 HTTPS 或 localhost 重试。';
    if (is('ERR_CODEC_OUT_OF_MEMORY') || error instanceof RangeError) return '处理资源不足，已停止。请选择更小的文件。';
    if (is('ERR_INVALID_UNCOMPRESSED_SIZE', 'ERR_INVALID_COMPRESSED_DATA')) return 'ZIP 压缩数据损坏、声明大小异常或超出安全限额，未下载任何内容。';
    return mode === 'decrypt' ? 'ZIP 格式损坏、结构异常或属于不支持的归档，未下载任何内容。' : 'ZIP 加密失败：浏览器能力或可用资源不足，请重试或选择更小的文件。';
  }

  async function fileCrypt(mode = 'encrypt') {
    if (fileTask) return;
    const task = {
      controller: new AbortController(), msg: el('filecrypt-msg'), progress: el('filecrypt-progress'),
      buttons: [el('filecrypt-encrypt'), el('filecrypt-decrypt')], cancel: el('filecrypt-cancel')
    };
    fileTask = task;
    busy(task.buttons, true);
    busy([task.cancel], false);
    if (task.cancel) task.cancel.hidden = false;
    if (task.progress) task.progress.hidden = false;
    setProgress(task, 0);
    let zip, reader, output;
    const signal = task.controller.signal;
    try {
      if (mode !== 'encrypt' && mode !== 'decrypt') throw problem('未知操作，请选择加密或解密。');
      cryptoAPI();
      if (!root.WritableStream || !root.AbortController) throw problem('浏览器不支持异步流与取消，请升级浏览器。');
      const input = el('filecrypt-file');
      const file = input && input.files && input.files[0];
      if (!file) throw problem('请选择一个文件。');
      if (input.files.length !== 1) throw problem('每次只能选择一个文件。');
      if (!Number.isSafeInteger(file.size) || file.size > FILE_LIMIT) throw problem('文件超过 100 MiB 上限，已拒绝处理以避免内存不足。');
      const password = passwordValue(el('filecrypt-password'), mode === 'encrypt');
      let confirmed = false;
      if (file.size > CONFIRM_LIMIT) {
        if (!root.confirm('文件超过 25 MiB，处理可能占用较多内存和时间。确认继续？')) throw new DOMException('Cancelled', 'AbortError');
        confirmed = true;
      }
      show(task.msg, '正在准备本地加密组件…');
      if (mode === 'decrypt') await zipPreflight(file, signal);
      aborted(signal);
      zip = await withAbort(loadZip(), signal);
      aborted(signal);
      let blob, name;
      if (mode === 'encrypt') {
        name = safeName(file.name);
        output = boundedOutput(task, FILE_LIMIT);
        const writer = new zip.ZipWriter(output.stream, {
          password, encryptionStrength: 3, zipCrypto: false, level: 0, zip64: false,
          extendedTimestamp: false, ntfsTimestamp: false, lastModDate: new Date(1980, 0, 1),
          msDosCompatible: true, externalFileAttributes: 0, comment: '', dataDescriptor: true,
          bufferedWrite: false, useWebWorkers: true, useCompressionStream: false, signal
        });
        show(task.msg, '正在生成 AES-256 ZIP，可随时取消…');
        await writer.add(name, new zip.BlobReader(file), {
          signal, onprogress: done => setProgress(task, file.size ? done / file.size * 94 : 94)
        });
        aborted(signal);
        await writer.close();
        aborted(signal);
        blob = output.blob('application/zip');
        name += '.zip';
      } else {
        reader = new zip.ZipReader(new zip.BlobReader(file), {
          strictness: 'strict', filenameValidation: 'strict', checkOverlappingEntry: true,
          checkCrc32: true, checkAuthenticationCode: true, useWebWorkers: true, useCompressionStream: false, signal
        });
        let entry, count = 0;
        for await (const current of reader.getEntriesGenerator()) {
          aborted(signal);
          if (++count > 1) throw problem('当前仅支持单文件 ZIP，已拒绝多条目归档。');
          entry = current;
        }
        const unixType = entry && ((entry.unixMode || entry.unixExternalUpper || 0) & 0xf000);
        if (!entry || entry.directory || entry.symlink || (unixType !== 0 && unixType !== 0x8000)) {
          throw problem('当前仅支持 1 个普通文件，不支持目录、符号链接或设备条目。');
        }
        if (!entry.encrypted || entry.zipCrypto || !validAES(entry.extraFieldAES)) {
          throw problem('该文件不是受支持的 AES-256 ZIP；不支持未加密 ZIP、ZipCrypto、AES-128/192 或 .7z。');
        }
        if (![0, 8, 9].includes(entry.compressionMethod)) throw problem('不支持该 ZIP 压缩算法；仅支持 Store、Deflate、Deflate64。');
        if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0 || entry.uncompressedSize > FILE_LIMIT) {
          throw problem('ZIP 声明的解压大小超过 100 MiB 或无效，已拒绝处理。');
        }
        if (!Number.isSafeInteger(entry.compressedSize) || entry.compressedSize < 28 || entry.compressedSize > file.size) {
          throw problem('ZIP 声明的加密数据大小异常，已拒绝处理。');
        }
        if (!confirmed && entry.uncompressedSize > CONFIRM_LIMIT && !root.confirm('ZIP 解压后超过 25 MiB，可能占用较多内存。确认继续？')) {
          throw new DOMException('Cancelled', 'AbortError');
        }
        aborted(signal);
        name = safeName(entry.filename);
        output = boundedOutput(task, FILE_LIMIT, entry.uncompressedSize);
        show(task.msg, '正在解密与认证；全部验证通过前不会下载明文…');
        // Keep unauthenticated bytes private; publish only after getData and all size checks succeed.
        await entry.getData(output.stream, {
          password, signal, checkCrc32: true, checkAuthenticationCode: true,
          onprogress: (done, total) => setProgress(task, total ? done / total * 94 : 94)
        });
        aborted(signal);
        const localAES = entry.localDirectory && entry.localDirectory.extraFieldAES;
        if (!validAES(localAES) || !localAES.data.every((byte, index) => byte === entry.extraFieldAES.data[index])) {
          throw problem('ZIP 本地头与目录的 AES 参数不一致，已拒绝下载。');
        }
        blob = output.blob('application/octet-stream');
        await reader.close();
        reader = null;
      }
      aborted(signal);
      saveBlob(blob, name);
      setProgress(task, 100);
      show(task.msg, mode === 'encrypt' ? '加密完成，已触发 ZIP 下载。ZIP 文件名和大小可见，请使用强密码。' : '全部解密认证与大小检查通过，已触发文件下载。ZIP 文件名本身不受内容认证保护。');
    } catch (error) {
      const reason = signal.aborted && signal.reason && signal.reason.toolError ? signal.reason : error;
      show(task.msg, reason.toolError ? reason.message : (signal.aborted || error.name === 'AbortError' ? '已取消，未下载任何内容。' : zipError(error, zip, mode)));
      setProgress(task, 0);
    } finally {
      if (reader) { try { await reader.close(); } catch {} }
      if (output) output.clear();
      if (zip) { try { await zip.terminateWorkers(); } catch {} }
      if (fileTask === task) fileTask = null;
      busy(task.buttons, false);
      busy([task.cancel], true);
      if (task.cancel) task.cancel.hidden = true;
    }
  }

  function fileCryptCancel() {
    if (!fileTask || fileTask.controller.signal.aborted) return;
    fileTask.controller.abort(new DOMException('Cancelled', 'AbortError'));
    show(fileTask.msg, '正在取消并丢弃未完成数据…');
    busy([fileTask.cancel], true);
  }

  async function safeToolCopy(id, msgId) {
    const node = el(id), msg = el(msgId);
    const text = node && (typeof node.value === 'string' ? node.value : node.textContent);
    if (!text) { show(msg, '暂无可复制内容，请先生成结果。'); return; }
    try {
      if (!root.navigator.clipboard || !root.navigator.clipboard.writeText) throw new Error('Clipboard unavailable');
      await root.navigator.clipboard.writeText(text);
      show(msg, '已复制到剪贴板；如含敏感内容，请勿粘贴到不可信位置。');
    } catch {
      try {
        if (typeof node.select === 'function') { node.focus(); node.select(); }
        else {
          const selection = root.getSelection();
          const range = document.createRange();
          range.selectNodeContents(node);
          selection.removeAllRanges();
          selection.addRange(range);
        }
      } catch {}
      show(msg, '无法访问剪贴板，请手动选中结果，按 Ctrl+C（Mac 为 ⌘C）复制。');
    }
  }

  Object.assign(root, { textCrypt, jwtDecode, fileCrypt, fileCryptCancel, safeToolCopy });
})(globalThis);
