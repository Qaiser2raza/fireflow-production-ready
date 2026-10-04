const fs = require('fs');
const path = require('path');

module.exports = async function(context) {
    const appOutDir = context.appOutDir;
    const projectDir = path.dirname(path.dirname(appOutDir));
    const appDir = path.join(appOutDir, 'resources', 'app');

    const srcPrisma = path.join(projectDir, 'node_modules', '.prisma');
    const destPrisma = path.join(appDir, 'node_modules', '.prisma');

    console.log('[afterPack] Copying .prisma from:', srcPrisma);
    console.log('[afterPack] To:', destPrisma);

    if (fs.existsSync(srcPrisma)) {
        fs.cpSync(srcPrisma, destPrisma, { recursive: true });
        console.log('[afterPack] Copied .prisma client to packaged app');
    } else {
        console.warn('[afterPack] .prisma client not found at', srcPrisma);
    }
};
