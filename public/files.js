'use strict';

function fileBytes(file) {
  return file.data.length * .75 - (file.data.endsWith('==') ? 2 : file.data.endsWith('=') ? 1 : 0);
}

function fileDetails(file) {
  const size = fileBytes(file);
  const units = size < 1024 ? size + ' B' : size < 1048576 ? Math.ceil(size / 1024) + ' KB' :
    (size / 1048576).toFixed(1) + ' MB';
  const ext = file.name.match(/\.([a-z0-9]{1,10})$/i)?.[1]?.toUpperCase() || '文件';
  return { ext, info: ext + ' · ' + units };
}

function fileImage(file) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) return;
  const img = node('img');
  img.src = 'data:' + file.type + ';base64,' + file.data;
  img.alt = file.name;
  return img;
}

function previewFile(file) {
  const dialog = byId('preview');
  const box = byId('preview-content');
  const download = byId('download');
  const zoom = byId('zoom');
  const img = fileImage(file);
  const { info, ext } = fileDetails(file);
  byId('preview-title').textContent = file.name;
  byId('preview-size').textContent = info;
  const bytes = Uint8Array.from(atob(file.data), char => char.charCodeAt(0));
  download.href = URL.createObjectURL(new Blob([bytes], {type:'application/octet-stream'}));
  download.download = file.name;
  zoom.hidden = !img;
  if (img) {
    box.replaceChildren(img);
    zoom.onclick = img.onclick = () => {
      const actual = img.classList.toggle('actual');
      zoom.title = actual ? '适应窗口' : '原始大小';
      zoom.setAttribute('aria-label', zoom.title);
      zoom.replaceChildren(icon(actual ? 'zoom-out' : 'zoom-in'));
    };
    zoom.replaceChildren(icon('zoom-in'));
    zoom.title = '原始大小';
    zoom.setAttribute('aria-label', zoom.title);
  } else {
    try {
      if (['DOCX', 'XLSX', 'PPTX', 'PDF'].includes(ext) || bytes.includes(0)) throw new Error();
      const text = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
      box.replaceChildren(node('pre', '', text.slice(0, 64000) + (text.length > 64000 ? '\n… 下载查看全文' : '')));
    } catch {
      const button = node('button', 'primary', '下载文件');
      button.onclick = () => download.click();
      const panel = node('div', 'file-summary');
      panel.append(icon('file-text'), node('strong', '', file.name), node('small', '', info), button);
      box.replaceChildren(panel);
    }
  }
  byId('close-preview').onclick = () => dialog.close();
  dialog.onclick = e => {
    if (e.target === dialog) dialog.close();
  };
  dialog.onclose = () => {
    URL.revokeObjectURL(download.href);
    download.removeAttribute('href');
    download.removeAttribute('download');
    byId('preview-title').textContent = byId('preview-size').textContent = '';
    box.replaceChildren();
    zoom.onclick = null;
  };
  dialog.showModal();
}

function fileChip(file, remove) {
  const img = fileImage(file);
  const { ext, info } = fileDetails(file);
  const chip = node('div', img ? 'file-chip photo' : 'file-chip');
  const preview = node('button', 'file-open');
  preview.type = 'button';
  preview.title = file.name + ' · ' + info;
  preview.setAttribute('aria-label', '查看 ' + file.name);
  preview.onclick = () => previewFile(file);
  if (img) preview.append(img);
  else {
    const badge = node('span', 'file-kind');
    badge.dataset.kind = ext;
    badge.append(icon('file-text'));
    const details = node('span', 'file-meta');
    details.append(node('strong', '', file.name), node('small', '', info));
    preview.append(badge, details);
  }
  chip.append(preview);
  if (remove) {
    const button = node('button', 'file-remove');
    button.type = 'button';
    button.title = '移除 ' + file.name;
    button.setAttribute('aria-label', button.title);
    button.append(icon('x'));
    button.onclick = remove;
    chip.append(button);
  }
  return chip;
}

function validateFiles(files) {
  if (files.length > 5) throw new Error('请分批发送，每次最多 5 个附件。');
  const bytes = files.reduce((sum,f) => sum + fileBytes(f), 0);
  if (bytes > 6 * 1024 * 1024) throw new Error('附件合计超过 6 MB，请分批发送。');
}

async function encodeFile(file) {
  let { name, type } = file;
  if (!file.size) throw new Error(name + ' 是空文件。');
  if (type.startsWith('image/') && !type.includes('svg') && window.createImageBitmap) {
    const img = await createImageBitmap(file).catch(() => null);
    if (img) {
      const scale = Math.min(1, 2000 / Math.max(img.width, img.height));
      if (scale < 1 || file.size > 4 * 1024 * 1024 || !['image/jpeg','image/png','image/webp'].includes(type)) {
        const canvas = node('canvas');
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        file = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .9));
        if (!file) throw new Error('无法处理这张图片。');
        type = file.type;
        name = name.replace(/\.[^.]+$/, '') + '.jpg';
      }
      img.close();
    }
  }
  if (file.size > 6 * 1024 * 1024) throw new Error(name + ' 超过 6 MB。');
  const data = await new Promise((resolve,reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(new Error('无法打开 ' + name));
    reader.readAsDataURL(file);
  });
  return { name, type, data };
}
