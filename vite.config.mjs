import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';

// Builds the portal's browser assets (resources/css + resources/js) into public/build.
// Express reads public/build/manifest.json to emit the hashed <link>/<script> tags.
export default defineConfig({
    base: '/build/',
    publicDir: false, // public/ is served by Express as-is; do not copy it into the build
    plugins: [tailwindcss()],
    build: {
        outDir: 'public/build',
        emptyOutDir: true,
        manifest: 'manifest.json',
        rollupOptions: {
            input: ['resources/css/app.css', 'resources/js/app.js'],
        },
    },
});
