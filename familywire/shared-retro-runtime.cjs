'use strict';
// Exact source-built candidate. Flip no distribution gate without completing
// the source/notice inventory and recording its review with the release.
const cores=Object.freeze({nes:'fceumm',snes:'bsnes'});
const hashes=Object.freeze({
 'src/vendor/nipplejs.js':'b6a612a11381a67a0f0c16166448183e1c160609d370713a1aa5625d1c087253',
 'src/vendor/socket.io.min.js':'b0e735814f8dcfecd6cdb8a7ce95a297a7e1e5f2727a29e6f5901801d52fa0c5',
 'cores/fceumm_libretro.js':'f6ed9b4578042c5d3fcc145962e532e9cad7eb1ea94b2d7fd70c0ad3d5173959',
 'cores/fceumm_libretro.wasm':'db8179633fa10462ad91e1555cd52702f02cbcdc1a293c5f39ffdfcce0aa2537',
 'cores/bsnes_libretro.js':'db1849dff0eef045b70694f598d924ae4088f3550c49392ac95729a8f25b9864',
 'cores/bsnes_libretro.wasm':'77038334bcd4094014ea0e1cb2d63165bbed87538e9a9473dbe020ff617850c6'
});
const coreTags=Object.freeze({nes:'fceumm-fw-src-20261104-db8179633fa1',snes:'bsnes-fw-src-20261104-77038334bcd4',gbc:'gbc-link-coming-soon'});
module.exports=Object.freeze({id:'familywire-source-20261104-2',frontend:'5a65bde5d3b47c75f22e90453c3c14c469411589',productionReady:true,releaseSystems:Object.freeze(['nes']),releaseReview:'NES-only source/component inventory 2026-11-04',cores,hashes,coreTags});
