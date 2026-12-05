'use strict';
var geoLastRequest = 0;
var geoCache = new Map();
var geoController = null;
var metaAddressController = null;
var geoPoint = null;
var speedController = null;
var speedAverages = [];

function geoValidate(lat, lon) {
  if (typeof lat !== 'number' || typeof lon !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) throw Error('经纬度超出范围：纬度 -90～90，经度 -180～180。');
  return { lat: lat, lon: lon };
}
function geoInputPoint() {
  var lat = $('geo-lat').value.trim(), lon = $('geo-lon').value.trim();
  var decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
  if (!decimal.test(lat) || !decimal.test(lon)) throw Error('请分别输入十进制纬度和经度，不要填写方向文字、逗号或空值。');
  return geoValidate(Number(lat), Number(lon));
}
function geoDelay(ms, signal) {
  return new Promise(function (resolve, reject) {
    if (!(ms > 0)) { resolve(); return; }
    if (signal.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
    var timer = setTimeout(done, ms);
    function done() { signal.removeEventListener('abort', stop); resolve(); }
    function stop() { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); }
    signal.addEventListener('abort', stop, { once: true });
  });
}
function geoError(code, message) {
  var error = Error(message);
  error.geoCode = code;
  return error;
}
async function geoRateLimit(signal) {
  var wait = 1200 - (Date.now() - geoLastRequest);
  if (wait > 0) await geoDelay(wait, signal);
  geoLastRequest = Date.now();
}
async function geoFallbackDelay(signal) {
  var wait = 1100 - (Date.now() - geoLastRequest);
  if (wait > 0) await geoDelay(wait, signal);
}
async function geoFetchJSON(url, signal, timeoutMs, provider) {
  if (geoCache.has(url)) return geoCache.get(url);
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
  geoLastRequest = Date.now();
  var timeout = new AbortController();
  var timer = setTimeout(function () { timeout.abort(); }, timeoutMs);
  var stop = function () { timeout.abort(); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    var response = await fetch(url, { signal: timeout.signal, credentials: 'omit', referrerPolicy: 'strict-origin-when-cross-origin' });
    if (response.status === 429) throw geoError('rate', provider + ' 免费查询服务暂时限流，请稍后再试。');
    if (!response.ok) throw geoError('http', provider + ' 地址查询服务暂不可用（' + response.status + '）。');
    var data;
    try { data = await response.json(); }
    catch (error) { throw geoError('format', provider + ' 查询服务返回的内容无法识别。'); }
    if (geoCache.size >= 30) geoCache.delete(geoCache.keys().next().value);
    geoCache.set(url, data);
    return data;
  } catch (error) {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    if (timeout.signal.aborted) throw geoError('timeout', provider + ' 地址查询超时，请检查网络后重试。');
    if (error instanceof TypeError) throw geoError('network', provider + ' 连接不到公开地址服务；可能是网络或跨域限制。');
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}
async function photonRequest(path, parameters, signal) {
  var url = new URL(path, 'https://photon.komoot.io');
  Object.keys(parameters).forEach(function (key) { url.searchParams.set(key, parameters[key]); });
  url.searchParams.set('lang', 'default');
  var data = await geoFetchJSON(url.href, signal, 6000, 'Photon');
  if (!data || !Array.isArray(data.features)) throw geoError('format', 'Photon 查询服务返回的内容无法识别。');
  return data.features;
}
async function nominatimRequest(path, parameters, signal) {
  var url = new URL(path, 'https://nominatim.openstreetmap.org');
  Object.keys(parameters).forEach(function (key) { url.searchParams.set(key, parameters[key]); });
  return geoFetchJSON(url.href, signal, 8000, 'Nominatim');
}
function geoAddress(feature) {
  var p = feature.properties, parts = [];
  ['country', 'state', 'county', 'city', 'district', 'locality', 'street'].forEach(function (key) {
    var text = typeof p[key] === 'string' ? p[key].trim() : '';
    if (text && /[\u3400-\u9fff]/.test(text) && parts.indexOf(text) < 0) parts.push(text);
  });
  var name = typeof p.name === 'string' ? p.name.trim() : '';
  if (/(小区|社区|花园|新村|家园|公寓|园区)$/.test(name) && !/[号栋幢室]/.test(name) && parts.indexOf(name) < 0) parts.push(name);
  return parts.join(' · ');
}
function photonFeature(feature) {
  var c = feature && feature.geometry && feature.geometry.coordinates;
  if (!Array.isArray(c) || c.length < 2) return null;
  var lat = Number(c[1]), lon = Number(c[0]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  if (!feature.properties || typeof feature.properties !== 'object') return null;
  return {
    lat: lat,
    lon: lon,
    name: typeof feature.properties.name === 'string' ? feature.properties.name.trim() : '',
    address: geoAddress(feature),
    region: geoRegion(feature),
    source: 'photon'
  };
}
function nominatimMissingCities(item, address, state) {
  var display = typeof item.display_name === 'string' ? item.display_name : '';
  var existing = address ? address.split(' · ') : [], missing = [], seen = [];
  display.split(',').forEach(function (part) {
    part = part.trim();
    if (!part || part.length > 30 || /\d/.test(part) || !/[\u3400-\u9fff]/.test(part)) return;
    if (!/(自治州|地区|盟|市)$/.test(part)) return;
    if (/(核心区|开发区|高新区|新区|示范区|功能区|景区)$/.test(part)) return;
    if (part === state || existing.indexOf(part) >= 0 || seen.indexOf(part) >= 0) return;
    seen.push(part);
    missing.push(part);
  });
  return missing.reverse();
}
function nominatimFeature(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  var lat = Number(item.lat), lon = Number(item.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  var a = item.address && typeof item.address === 'object' && !Array.isArray(item.address) ? item.address : {};
  var pick = function (keys) {
    for (var i = 0; i < keys.length; i++) {
      var value = a[keys[i]];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return '';
  };
  var feature = { properties: {
    countrycode: typeof a.country_code === 'string' ? a.country_code.toUpperCase() : '',
    country: pick(['country']),
    state: pick(['state', 'region']),
    county: pick(['state_district', 'county']),
    city: pick(['city', 'town', 'village', 'municipality', 'hamlet']),
    district: pick(['city_district', 'district', 'borough']),
    locality: pick(['suburb', 'neighbourhood', 'quarter']),
    street: pick(['road', 'pedestrian', 'footway', 'cycleway']),
    name: typeof item.name === 'string' ? item.name.trim() : ''
  } };
  var address = geoAddress(feature);
  var missing = nominatimMissingCities(item, address, feature.properties.state);
  if (missing.length) {
    var parts = address ? address.split(' · ') : [], at = 0;
    if (parts[0] && parts[0] === feature.properties.country) at = 1;
    if (feature.properties.state && parts[at] === feature.properties.state) at++;
    parts.splice.apply(parts, [at, 0].concat(missing));
    address = parts.join(' · ');
  }
  return {
    lat: lat,
    lon: lon,
    name: feature.properties.name,
    address: address,
    region: geoRegion(feature),
    source: 'nominatim'
  };
}
function geoUnique(items) {
  var seen = new Set(), unique = [];
  items.forEach(function (item) {
    if (!item) return;
    var key = item.lat.toFixed(5) + ',' + item.lon.toFixed(5) + ',' + item.name;
    if (seen.has(key)) return;
    seen.add(key);
    unique.push(item);
  });
  return unique;
}
function geoFailureError(errors) {
  var codes = errors.map(function (error) { return error && error.geoCode; });
  var message = codes.indexOf('network') >= 0 ? '连接不到公开地址服务，仅保留坐标；可能是网络或跨域限制。'
    : codes.indexOf('timeout') >= 0 ? '地址查询超时，仅保留坐标；请检查网络后重试。'
      : codes.indexOf('rate') >= 0 ? '免费查询服务暂时限流，请稍后再试。'
        : codes.indexOf('http') >= 0 ? '地址查询服务暂不可用，仅保留坐标；可以稍后再试。'
          : '查询服务返回的内容无法识别。';
  return geoError('combined', message);
}
async function geoReverseLookup(point, signal, progress) {
  var errors = [], photonResult = null, fallbackText = 'Photon 没有给出中文地址，正在改用 Nominatim 备用查询…';
  progress('正在用 Photon 查询中文参考地址…');
  try {
    var photonItems = (await photonRequest('/reverse', { lat: point.lat, lon: point.lon, limit: 1 }, signal)).map(photonFeature).filter(Boolean);
    photonResult = photonItems[0] || null;
    if (photonResult && photonResult.address) return photonResult;
  } catch (error) {
    if (signal.aborted) throw error;
    errors.push(error);
    fallbackText = 'Photon 查询失败，正在改用 Nominatim 备用查询…';
  }
  progress(fallbackText);
  await geoFallbackDelay(signal);
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
  var responded = false;
  try {
    var data = await nominatimRequest('/reverse', {
      format: 'jsonv2', lat: point.lat, lon: point.lon, zoom: 18, addressdetails: 1, layer: 'address', 'accept-language': 'zh-CN,zh'
    }, signal);
    responded = true;
    var nominatimResult = nominatimFeature(Array.isArray(data) ? data[0] : data);
    if (nominatimResult) return nominatimResult;
  } catch (error) {
    if (signal.aborted) throw error;
    errors.push(error);
  }
  if (photonResult) return photonResult;
  if (errors.length && !responded) throw geoFailureError(errors);
  return null;
}
async function geoSearchLookup(query, signal, progress) {
  var errors = [], reason = '';
  progress('正在用 Photon 查询地点…');
  try {
    var photonItems = geoUnique((await photonRequest('/api/', { q: query, limit: 5 }, signal)).map(photonFeature).filter(Boolean)).slice(0, 5);
    if (photonItems.length) return { items: photonItems, source: 'photon' };
    reason = 'Photon 没有找到匹配地点，正在改用 Nominatim 备用查询…';
  } catch (error) {
    if (signal.aborted) throw error;
    errors.push(error);
    reason = 'Photon 查询失败，正在改用 Nominatim 备用查询…';
  }
  progress(reason);
  await geoFallbackDelay(signal);
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
  try {
    var data = await nominatimRequest('/search', {
      format: 'jsonv2', q: query, limit: 5, addressdetails: 1, dedupe: 1, 'accept-language': 'zh-CN,zh'
    }, signal);
    if (!Array.isArray(data)) throw geoError('format', 'Nominatim 查询服务返回的内容无法识别。');
    return { items: geoUnique(data.map(nominatimFeature).filter(Boolean)).slice(0, 5), source: 'nominatim' };
  } catch (error) {
    if (signal.aborted) throw error;
    errors.push(error);
    throw geoFailureError(errors);
  }
}
function geoAttribution(container, source) {
  var line = document.createElement('p');
  line.className = 'small';
  line.textContent = '地图参考地址（附近对象）：数据 © OpenStreetMap contributors / ' + (source === 'nominatim' ? 'Nominatim' : 'Photon') + '；不包含门牌号，不代表精确拍摄点。';
  container.appendChild(line);
}
function geoRegion(feature) {
  if (!feature || !feature.properties) return 'unknown';
  var p = feature.properties, code = String(p.countrycode || '').toUpperCase();
  if (code === 'CN' || (!code && p.country === '中国')) {
    var region = [p.state, p.county, p.city, p.district].filter(Boolean).join(' ');
    return /香港|澳门|澳門|台湾|臺灣|Hong Kong|Macao|Macau|Taiwan/i.test(region) ? 'other' : 'mainland';
  }
  return /^[A-Z]{2}$/.test(code) ? 'other' : 'unknown';
}
function geoMapURL(point) {
  geoValidate(point.lat, point.lon);
  if (!point.region || point.region === 'unknown') return '';
  var coordinates = point.region === 'mainland' ? coordtransform.wgs84togcj02(point.lon, point.lat) : [point.lon, point.lat];
  var url = new URL('https://www.amap.com/ssr/embed/place');
  url.searchParams.set('lng', coordinates[0]);
  url.searchParams.set('lat', coordinates[1]);
  url.searchParams.set('name', '查询位置');
  url.searchParams.set('address', '按查询坐标标注，不代表精确拍摄地址');
  url.searchParams.set('zoom', '16');
  url.searchParams.set('platform', 'pc');
  url.searchParams.set('src', 'student-discount-checkup');
  return url.href;
}
function geoSelect(point, address, region) {
  geoPoint = geoValidate(point.lat, point.lon);
  geoPoint.region = region || 'unknown';
  $('geo-selected').hidden = false;
  $('geo-point').textContent = 'WGS84 · 纬度 ' + gpsNumber(point.lat) + '，经度 ' + gpsNumber(point.lon);
  $('geo-address').textContent = address ? '地图参考地址：' + address : '';
  $('geo-address').hidden = !address;
  var mapURL = geoMapURL(geoPoint);
  if (mapURL) $('geo-map-link').href = mapURL; else $('geo-map-link').removeAttribute('href');
  $('geo-map-link').hidden = !mapURL;
  $('geo-show-map').disabled = !mapURL;
  $('geo-map').hidden = true;
  $('geo-map').removeAttribute('src');
  $('geo-map-msg').textContent = mapURL ? '地图使用高德专用标点页；中国大陆坐标在本地近似转换为 GCJ-02，大陆以外不做偏移。原始坐标不修改。' : '未能确定地图区域，为避免转错坐标，暂不标点；仅保留原始坐标。';
}
function geoConsent() {
  if (!$('geo-consent').checked) throw Error('请先勾选同意发送坐标或地址；未同意不会查询或加载地图。');
}
function geoBusy(busy) {
  $('geo-reverse').disabled = busy;
  $('geo-search').disabled = busy;
}
async function geoReverse() {
  var controller;
  try {
    geoConsent();
    var point = geoInputPoint();
    if (geoController) geoController.abort();
    controller = geoController = new AbortController();
    geoBusy(true);
    $('geo-results').replaceChildren();
    geoSelect(point, '', 'unknown');
    $('geo-msg').textContent = '正在查询附近的中文参考地址…';
    await geoRateLimit(controller.signal);
    var result = await geoReverseLookup(point, controller.signal, function (text) { $('geo-msg').textContent = text; });
    if (controller.signal.aborted) return;
    var address = result ? result.address : '';
    geoSelect(point, address, result ? result.region : 'unknown');
    if (address) {
      var source = result.source === 'nominatim' ? 'Nominatim' : 'Photon';
      $('geo-msg').textContent = '已查询；来源：' + source + ' / © OpenStreetMap contributors。地址可能只到省市区，不能保证街道、小区覆盖。地图标点仍使用你输入的原坐标。';
    } else {
      $('geo-msg').textContent = '未查到中文参考地址，仅显示原坐标；不根据附近地名猜测地址。';
    }
  } catch (error) {
    if (!controller) {
      geoPoint = null;
      $('geo-selected').hidden = true;
      $('geo-map').removeAttribute('src');
      $('geo-results').replaceChildren();
    }
    if (!controller || !controller.signal.aborted) $('geo-msg').textContent = error.message;
  } finally {
    if (!controller || geoController === controller) { geoController = null; geoBusy(false); }
  }
}
async function geoSearch() {
  var controller;
  try {
    geoConsent();
    var query = $('geo-query').value.trim();
    if (query.length < 2 || query.length > 200) throw Error('请输入 2～200 个字符的地址或地点，建议带上城市。');
    if (geoController) geoController.abort();
    controller = geoController = new AbortController();
    geoBusy(true);
    $('geo-results').replaceChildren();
    $('geo-selected').hidden = true;
    $('geo-map').removeAttribute('src');
    geoPoint = null;
    $('geo-msg').textContent = '正在查询地点，需你从结果中确认…';
    await geoRateLimit(controller.signal);
    var lookup = await geoSearchLookup(query, controller.signal, function (text) { $('geo-msg').textContent = text; });
    if (controller.signal.aborted) return;
    lookup.items.forEach(function (result) {
      var button = document.createElement('button');
      button.type = 'button'; button.className = 'geo-result';
      var title = result.name || '未命名地点';
      button.textContent = title + (result.address ? ' — ' + result.address : '（没有中文参考地址）') + '\n纬度 ' + gpsNumber(result.lat) + '，经度 ' + gpsNumber(result.lon);
      button.addEventListener('click', function () {
        if (!$('geo-consent').checked) return;
        var point = { lat: result.lat, lon: result.lon };
        $('geo-lat').value = gpsNumber(point.lat); $('geo-lon').value = gpsNumber(point.lon);
        geoSelect(point, result.address, result.region);
        $('geo-msg').textContent = '已选择地图数据库中的匹配地点，请核对城市；同名地点可能不止一个。';
      });
      $('geo-results').appendChild(button);
    });
    if (lookup.items.length) geoAttribution($('geo-results'), lookup.source);
    $('geo-msg').textContent = lookup.items.length ? '找到 ' + lookup.items.length + ' 个匹配地点，请选择正确的一项。' : '没有找到匹配地点，请补充城市或换一种写法；未生成坐标。';
  } catch (error) {
    if (!controller) {
      geoPoint = null;
      $('geo-selected').hidden = true;
      $('geo-map').removeAttribute('src');
      $('geo-results').replaceChildren();
    }
    if (!controller || !controller.signal.aborted) $('geo-msg').textContent = error.message;
  } finally {
    if (!controller || geoController === controller) { geoController = null; geoBusy(false); }
  }
}
function geoShowMap() {
  try {
    geoConsent();
    if (!geoPoint) throw Error('请先查询并选择一个位置。');
    var mapURL = geoMapURL(geoPoint);
    if (!mapURL) throw Error('无法确定地图区域，暂不转换和标点。');
    $('geo-map').src = mapURL;
    $('geo-map').hidden = false;
    $('geo-map-msg').textContent = '仅标注查询坐标，不自动定位设备。中国大陆已转换一次 GCJ-02，大陆以外不偏移；若内嵌页无法加载，可打开独立地图页面。';
  } catch (error) { $('geo-msg').textContent = error.message; }
}
function metaAddressCancel() {
  if (metaAddressController) metaAddressController.abort();
  metaAddressController = null;
}
async function metaAddressLookup() {
  var selected = toolsState.meta;
  if (!selected || !selected.meta.gps) return;
  var point = selected.meta.gps;
  if (point.datum && !/^WGS[ -]?84$/i.test(point.datum)) return;
  var button = $('meta-address-btn'), output = $('meta-address'), message = $('meta-address-msg');
  if (!button || !output || !message) return;
  metaAddressCancel();
  var controller = metaAddressController = new AbortController();
  var originalLabel = button.textContent;
  button.disabled = true;
  button.textContent = '正在查询，请稍候…';
  output.hidden = true; output.textContent = '';
  message.textContent = '正在发送坐标并查询中文参考地址…';
  try {
    await geoRateLimit(controller.signal);
    var result = await geoReverseLookup(point, controller.signal, function (text) {
      if (toolsState.meta === selected) message.textContent = text;
    });
    if (controller.signal.aborted || toolsState.meta !== selected) return;
    var address = result ? result.address : '';
    if (address) {
      var source = result.source === 'nominatim' ? 'Nominatim' : 'Photon';
      output.textContent = '地图参考地址：' + address;
      output.hidden = false;
      message.textContent = '来源：' + source + ' / © OpenStreetMap contributors。这是附近对象的参考地址，资料缺失时可能只有省市区，不代表精确拍摄点。';
    } else {
      message.textContent = '未查到中文地址，仅显示照片原始坐标，不猜测地址。';
    }
  } catch (error) {
    if (!controller.signal.aborted && toolsState.meta === selected) message.textContent = error.message;
  } finally {
    if (metaAddressController === controller) {
      metaAddressController = null;
      if (toolsState.meta === selected) {
        button.disabled = false;
        button.textContent = originalLabel;
      }
    }
  }
}
$('geo-consent').addEventListener('change', function () {
  if (this.checked) return;
  if (geoController) geoController.abort();
  $('geo-map').removeAttribute('src');
  $('geo-selected').hidden = true;
  $('geo-map-link').removeAttribute('href');
  $('geo-results').replaceChildren();
  $('geo-msg').textContent = '已撤销同意，停止查询并关闭地图。';
  geoPoint = null;
});
function speedStop() {
  if (speedController) speedController.abort();
}
async function speedStart() {
  var message = $('speed-msg'), result = $('speed-result');
  if (speedController) return;
  if (!$('speed-consent').checked) { message.textContent = '请先确认本次流量消耗，再开始测试。'; return; }
  var controller = speedController = new AbortController();
  var bytes = 0, duration = 0, timedOut = false;
  var partBytes = 8 * 1024 * 1024, budget = 3 * partBytes;
  var timer = setTimeout(function () { timedOut = true; controller.abort(); }, 45000);
  $('speed-start').disabled = true; $('speed-stop').disabled = false;
  $('speed-progress').value = 0; result.textContent = '';
  try {
    for (var part = 0; part < 3; part++) {
      var start = performance.now(), partReceived = 0;
      message.textContent = '正在下载第 ' + (part + 1) + '/3 组测试数据…';
      var url = new URL('speed-test.bin', document.baseURI);
      url.searchParams.set('run', crypto.randomUUID());
      var response = await fetch(url.href, { signal: controller.signal, credentials: 'omit', cache: 'no-store', referrerPolicy: 'strict-origin-when-cross-origin' });
      if (!response.ok || !response.body) throw Error('测速服务暂不可用（' + response.status + '）。');
      var reader = response.body.getReader();
      while (true) {
        var chunk = await reader.read();
        if (chunk.done) break;
        partReceived += chunk.value.byteLength; bytes += chunk.value.byteLength;
        if (partReceived > partBytes || bytes > budget) { await reader.cancel(); throw Error('测速服务返回的数据超出预算，已中止，不再继续下载。'); }
        $('speed-progress').value = bytes;
        message.textContent = '已下载 ' + (bytes / 1048576).toFixed(1) + ' / 24 MiB，可随时停止。';
      }
      if (partReceived !== partBytes) throw Error('测速数据不完整，未生成速度结果。');
      duration += performance.now() - start;
    }
    var mbps = bytes * 8 / (duration / 1000) / 1000000;
    if (!Number.isFinite(mbps) || duration <= 0) throw Error('本次计时无效，请重新测试。');
    speedAverages.push(mbps);
    if (speedAverages.length > 10) speedAverages.shift();
    var average = speedAverages.reduce(function (a, b) { return a + b; }, 0) / speedAverages.length;
    result.textContent = '估计下载速度 ' + mbps.toFixed(2) + ' Mbps（' + (mbps / 8).toFixed(2) + ' MB/s）' + (speedAverages.length > 1 ? '；最近 ' + speedAverages.length + ' 次平均 ' + average.toFixed(2) + ' Mbps。' : '。');
    message.textContent = '完成：下载 24 MiB，另有少量协议开销。这是到本站托管节点的估计值，多次平均更有参考价值。';
  } catch (error) {
    result.textContent = '';
    message.textContent = (controller.signal.aborted ? (timedOut ? '测试超时，已停止。' : '已停止测试。') : (error instanceof TypeError ? '连接不到测速服务，请检查网络。' : error.message)) + ' 已接收 ' + (bytes / 1048576).toFixed(2) + ' MiB；未自动重试。';
  } finally {
    clearTimeout(timer);
    speedController = null;
    $('speed-start').disabled = false; $('speed-stop').disabled = true;
  }
}
$('speed-consent').addEventListener('change', function () { if (!this.checked) speedStop(); });
