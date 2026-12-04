import assert from 'node:assert/strict';

export async function exerciseUiTree(page, docker) {
  page.setDefaultTimeout(10000);
  docker('sh','-c', "mkdir -p '/workspace/drop test' /workspace/destination && printf '#!/bin/sh\npwd\ncat\n' > '/workspace/drop test/run me' && chmod +x '/workspace/drop test/run me' && printf 'FROM-INPUT\n' > '/workspace/drop test/input.txt'");
  const startingUrl = page.url();
  await page.locator('#nav-files').click();
  const row = path => page.locator('[data-file-path='+JSON.stringify(path)+']').first();
  const expand = path => row(path).locator('.tree-entry-disclosure').click();
  const name = path => row(path).locator('.tree-entry-name');
  const menu = (path, item) => name(path).click({button:'right'}).then(() =>
    page.getByRole('menuitem',{name:item,exact:true}).click());
  await expand('/');
  await expand('/workspace');
  await expand('/workspace/drop test');
  const executable = '/workspace/drop test/run me';
  const source = '/workspace/drop test/input.txt';
  assert.equal(await row(executable).getAttribute('data-executable'),'true');
  const downloadPromise = page.waitForEvent('download');
  await name(source).click({modifiers:['Control']});
  assert.equal((await downloadPromise).suggestedFilename(),'input.txt');
  await expand('/workspace/destination');
  await name(source).click();
  await menu('/workspace/destination','Copy here');
  await name('/workspace/destination/input.txt').waitFor();

  await menu(executable,'Run');
  assert.match(await page.getByRole('textbox',{name:'Command',exact:true}).inputValue(),/run me/);
  assert.equal(await page.locator('#nav-files').getAttribute('aria-pressed'),'true');
  await page.locator('.launch-cwd summary').click();
  assert.equal(await page.getByRole('textbox',{name:'Working directory'}).inputValue(), '/workspace/drop test');
  assert.equal(await page.locator('.terminal-tab[data-terminal]').count(),0);
  await page.locator('#nav-files').click();
  await name(source).dragTo(name(executable));
  assert.equal(await page.getByRole('textbox',{name:'Server input path'}).inputValue(),source);
  await page.locator('#start-terminal').click();
  await page.locator('.terminal-frame:not([hidden]) .xterm-rows').getByText('FROM-INPUT',{exact:true}).waitFor();
  await page.locator('.terminal-frame:not([hidden]) .xterm-rows').getByText('/workspace/drop test',{exact:true}).waitFor();
  assert.equal(page.url(),startingUrl);

  await page.locator('#nav-terminal').click();
  const terminal = page.locator('.terminal-tree-slot .terminal-tab[data-terminal]').first();
  assert.ok(await terminal.locator('..').locator('[data-close-terminal]').isVisible());
  assert.equal(await terminal.locator('..').locator('.terminal-pip-button').count(),0);
  await terminal.click({button:'right'});
  const fullscreen = page.getByRole('menuitem',{name:'Fullscreen',exact:true});
  if (await fullscreen.isVisible()) {
    await fullscreen.click();
    await page.waitForFunction(() => document.fullscreenElement?.matches('.terminal-workspace'));
    await page.evaluate(() => document.exitFullscreen());
  }
  await page.locator('#nav-workspace').click();
  await page.locator('[data-node="~"]').click();
  assert.equal(page.url(),startingUrl);
  await page.locator('.terminal-drawer .terminal-workspace').waitFor({state:'hidden'});
  console.log('PASS: Files selection, copy, download, executable drop, sandbox working directory and terminal context menu');
}
