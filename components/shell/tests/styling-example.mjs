// The Shell fixture signs these exact bytes. The app has no frontend framework or CSS bundle.
export function mount(root, context) {
  const view = document.createElement('section');
  view.className = 'fp-library';
  view.innerHTML = `
    <header class="fp-page-header"><h2>Styling example</h2>
      <button class="fp-button" data-variant="primary" type="button">Add brief</button>
    </header>
    <label class="fp-field fp-library-search">Filter briefs<input class="fp-input" type="search"></label>
    <ul class="fp-library-grid" aria-label="Briefs"></ul>
    <p class="fp-status" role="status"></p>`;
  const names = ['Quarterly planning', 'Operations review'];
  const search = view.querySelector('input');
  const list = view.querySelector('ul');
  const status = view.querySelector('[role=status]');
  function render() {
    const filtered = names.filter(name => name.toLowerCase().includes(search.value.toLowerCase()));
    list.replaceChildren(...filtered.map(name => {
      const row = document.createElement('li');
      row.className = 'fp-card';
      row.textContent = name;
      return row;
    }));
    status.dataset.kind = filtered.length ? 'info' : 'empty';
    status.textContent = filtered.length ? filtered.length + ' briefs' : 'No matching briefs';
  }
  view.querySelector('button').addEventListener('click', () => {
    names.push('Brief ' + (names.length + 1));
    search.value = '';
    render();
  }, {signal: context.signal});
  search.addEventListener('input', render, {signal: context.signal});
  render();
  root.append(view);
  return {unmount() { view.remove(); }};
}
