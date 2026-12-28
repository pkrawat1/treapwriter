import './copy.js';

// Beside the text the contents are always open, above it they would push it
// off the screen.
const contents = document.querySelector('.contents details');
const beside = matchMedia('(min-width: 1080px)');
const set = () => (contents.open = beside.matches);
beside.addEventListener('change', set);
set();
