const { Given, When, Then } = require('@cucumber/cucumber');
const assert = require('assert');
const { dollarsToCents, formatDollars } = require('../support/conversions');
const { recordExpense } = require('../support/expense-flow');

// It starts with nothing until it syncs, like a device just signed in.
Given('a second device', async function () {
  await this.addSecondDevice();
});

Given('a second device synced with this one', async function () {
  await this.addSecondDevice();
  await this.syncDevices();
});

// Devices synced by "both devices sync" never sign in, so the app doesn't
// sync them on its own, and reopening before that step is as good as
// reopening offline.
When('I reopen the app on both devices', async function () {
  await this.onEachDevice(async () => {
    await this.openApp('/');
    await this.page.waitForSelector('h2');
  });
});

// Recorded before "both devices sync", so neither device has the other's
// expense yet, as if each were offline.
When(
  /^(I record|the second device records) an? \$([0-9.]+) "([^"]*)" expense from "([^"]*)"$/,
  async function (device, dollars, category, account) {
    await this.ensureAccount(account);
    await this.ensureCategory(category);
    const record = () =>
      recordExpense(this, {
        who: 'Somewhere',
        account,
        cents: dollarsToCents(dollars),
        category,
      });
    await (device === 'I record' ? record() : this.onSecondDevice(record));
  }
);

When('both devices sync', async function () {
  await this.syncDevices();
});

// Both sign in as the same family, and the app syncs from then on.
async function signInBothDevices() {
  const user = await this.ensureSyncUser();
  await this.onEachDevice(() => this.signInAndSync(user));
  await this.waitForDevicesToMatch();
}
When('both devices sign in to sync', signInBothDevices);
Given('both devices have signed in to sync', signInBothDevices);

Given('I have signed in to sync', async function () {
  await this.signInAndSync(await this.ensureSyncUser());
});

// Every scenario starts on a fresh device; this checks it.
Given('I have never signed in to sync', async function () {
  assert.strictEqual(
    await this.readSavedSyncServer(),
    null,
    'This device has a sync server saved, as if it had signed in before'
  );
});

Given('my sync session has ended', async function () {
  await this.endSyncSession();
});

Given('my sync password is changed on another device', async function () {
  await this.changeSyncPassword();
});

When('I sign in to sync with the wrong password', async function () {
  const { name } = await this.ensureSyncUser();
  await this.signInToSync({ name, password: 'not-the-password' });
});

Then('I should see the error {string}', async function (title) {
  await this.waitForError(title);
});

Then('I should not see an error', async function () {
  await this.assertNoErrorWasShown();
});

Then('I should see {string}', async function (text) {
  await this.waitForText(text);
});

Then('I should not see {string}', async function (text) {
  await this.assertNoText(text);
});

Then(
  /^the second device should show an? \$([0-9,.]+) transaction$/,
  async function (dollars) {
    // Live sync may still be delivering it.
    await this.waitForDevicesToMatch();
    await this.onSecondDevice(async () => {
      await this.openTab('Transactions');
      await this.waitForHeadingStartingWith('Transactions');
      await this.waitForTransactionRow({ amount: formatDollars(dollars) });
    });
  }
);

// The transaction is named by its payee ("Monthly refill") or its amount
// ($80.00).
Then(
  /^each device should show just one (?:"([^"]*)"|\$([0-9,.]+)) transaction dated (\S+)$/,
  async function (who, dollars, date) {
    const amount = dollars && formatDollars(dollars);
    const described = who ? `"${who}"` : amount;
    await this.onEachDevice(async () => {
      await this.openTab('Transactions');
      await this.waitForHeadingStartingWith('Transactions');
      await this.waitForTransactionRow({ who, amount, date });
      const matching = (await this.readTransactionRows()).filter(
        (row) =>
          (!who || row.who === who) &&
          (!amount || row.amount === amount) &&
          row.date === date
      );
      assert.strictEqual(
        matching.length,
        1,
        `Expected one ${described} transaction dated ${date}, but the list shows ` +
          matching.length
      );
    });
  }
);

Then(
  /^each device's budget overview should show "([^"]*)" with \$([0-9.]+) remaining$/,
  async function (name, dollars) {
    await this.onEachDevice(async () => {
      await this.openApp('/budget');
      await this.waitForBudgetOverview();
      await this.waitForRemainingShown(name, Number(dollars).toFixed(2));
    });
  }
);
