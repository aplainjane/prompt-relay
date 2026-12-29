// Keep only capability fields meant for the browser. SDK initialization can also contain account data.
const levels = ['none','minimal','low','medium','high','xhigh','max','ultra','persistent'];

export function catalogModels(rows) {
  const choices = rows.filter(m => typeof m.id === 'string' && /^[a-zA-Z0-9][\w./:-]{0,99}$/.test(m.id))
    .map(m => ({
      id: m.id, label: m.label || m.id,
      efforts: levels.filter(level => m.efforts?.includes(level)),
      ...(m.variants && { variants: m.variants }),
    }));
  if (!choices.some(m => m.id === 'default')) {
    // For implicit selection, offer only settings shared across the models with explicit tiers.
    const tiered = choices.filter(m => m.efforts.length);
    const efforts = tiered[0]?.efforts.filter(level => tiered.every(m => m.efforts.includes(level))) || [];
    choices.unshift({ id:'default', label:'默认模型', efforts });
  }
  return choices;
}

export function resolveModel(choices, model = 'default', effort = 'default') {
  if (model === 'default' && effort === 'default') return { model };
  const selected = choices.find(m => m.id === model);
  if (!selected) throw new Error('当前客户端未提供这个模型，请刷新列表后重选。');
  if (effort === 'default') return { model };
  if (!selected.efforts.includes(effort)) throw new Error('此模型不支持所选推理强度，请重新选择。');
  return { model: selected.variants?.[effort] ?? model, effort };
}

export function antigravityModels(stdout) {
  const models = new Map();
  for (const line of stdout.split(/\r?\n/)) {
    const [id,label] = line.trim().split('\t');
    if (!id || !label) continue;
    const match = /^(.*) \((none|low|medium|high|xhigh|max)\)$/i.exec(label);
    const effort = match?.[2].toLowerCase();
    if (!effort || !id.endsWith('-' + effort)) {
      models.set(id, { id, label });
      continue;
    }
    const family = id.slice(0,-effort.length-1);
    // Keep the client's first advertised variant as the default for this family.
    const group = models.get(family) || { id, label:match[1], efforts:[], variants:{} };
    if (!group.variants) continue;
    group.efforts.push(effort);
    group.variants[effort] = id;
    models.set(family, group);
  }
  return [...models.values()];
}
