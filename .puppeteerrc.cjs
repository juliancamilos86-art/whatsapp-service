const { join } = require('path');

/**
 * @type {import("puppeteer").Configuration}
 */
module.exports = {
  // Cambia la ubicación de caché a una carpeta accesible por Render
  cacheDirectory: join(__dirname, '.cache', 'puppeteer'),
  
  // Asegura que se descargue Chrome
  chrome: {
    skipDownload: false,
  },
};