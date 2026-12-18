const { setWorldConstructor } = require('@cucumber/cucumber');
const assert = require('assert');
const puppeteer = require('puppeteer');
const { randomUUID } = require('crypto');
const {
  timestampDaysAgo,
  timestampForDay,
  yearMonthMonthsAgo,
} = require('./conversions');
const {
  BROWSER_COUCHDB_URL,
  CHROME_ARGS,
  COUCHDB_AUTH,
  changeScenarioUserPassword,
  createScenarioDb,
  createScenarioUser,
  deleteScenarioDb,
  deleteScenarioUser,
} = require('./couchdb');

const BASE_URL = 'http://localhost:5000';

// Makes every page the given tab loads from now on believe it is local noon on
// the given day.
const freezeClockOn = (page, dateString) =>
  page.evaluateOnNewDocument((date) => {
    const RealDate = Date;
    const fixed = new RealDate(`${date}T12:00:00`).getTime();
    function FrozenDate(...args) {
      if (!(this instanceof FrozenDate)) return String(new RealDate(fixed));
      return args.length ? new RealDate(...args) : new RealDate(fixed);
    }
    FrozenDate.prototype = RealDate.prototype;
    FrozenDate.now = () => fixed;
    FrozenDate.parse = RealDate.parse;
    FrozenDate.UTC = RealDate.UTC;
    window.Date = FrozenDate;
  }, dateString);

// Puppeteer waits 30s by default, but anything the app shows appears well
// within 5s, so a missing element fails fast. Page loads get longer, since
// networkidle0 also waits out the service worker's precaching.
const setTimeoutsOn = (page) => {
  page.setDefaultTimeout(5000);
  page.setDefaultNavigationTimeout(15000);
};

// Run in the page: whether any element without child elements reads exactly
// the given text.
const hasElementWithText = (text) =>
  [...document.querySelectorAll('body *')].some(
    (el) => el.childElementCount === 0 && el.textContent.trim() === text
  );

// Run in the page before the app: keeps the title of every error the banner
// shows, so a step can tell whether one came and went.
const recordErrorsShown = () => {
  window.__errorsShown = [];
  new MutationObserver(() => {
    for (const el of document.querySelectorAll('[role="alert"] .error-title')) {
      const title = el.textContent.trim();
      if (!window.__errorsShown.includes(title)) {
        window.__errorsShown.push(title);
      }
    }
  }).observe(document, { childList: true, subtree: true, characterData: true });
};

class CustomWorld {
  constructor() {
    // The accounts and categories seeded so far, by the name the scenario
    // gave them, so a later step can refer to one by that name, or by "its"
    // for the category seeded last.
    this.accountIds = {};
    this.categoryIds = {};
    this.lastCategoryId = null;
    this.lastRecurringId = null;
    this.pagesSyncingLive = new WeakSet();
  }

  async launch() {
    if (!this.browser) {
      this.browser = await puppeteer.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', ...CHROME_ARGS],
      });
      this.page = await this.browser.newPage();
      setTimeoutsOn(this.page);

      // Chrome fires this once, early, on any page it judges installable, so
      // the listener has to be in place before the first navigation rather
      // than added by the step that asserts on it.
      await this.page.evaluateOnNewDocument(() => {
        window.__installPromptFired = false;
        window.addEventListener('beforeinstallprompt', () => {
          window.__installPromptFired = true;
        });
      });
      await this.page.evaluateOnNewDocument(recordErrorsShown);
    }
  }

  // Fixes the date every page the browser loads from now on believes it is:
  // local noon on the given day. Registered before the app is opened; if it
  // already is, a reload brings the shim into effect. A second device added
  // later gets the same date.
  async freezeClockAt(dateString) {
    this.frozenDate = dateString;
    await freezeClockOn(this.page, dateString);
    if (this.page.url().startsWith(BASE_URL)) {
      await this.page.reload({ waitUntil: 'networkidle0' });
    }
  }

  // Another device on the same budget: a browser context of its own, so it
  // has storage of its own, with the app open.
  async addSecondDevice() {
    const context = await this.browser.createBrowserContext();
    this.secondPage = await context.newPage();
    setTimeoutsOn(this.secondPage);
    if (this.frozenDate) {
      await freezeClockOn(this.secondPage, this.frozenDate);
    }
    await this.onSecondDevice(() => this.ensureAppLoaded());
  }

  // Runs the given steps against the second device instead of the first.
  async onSecondDevice(steps) {
    const firstPage = this.page;
    this.page = this.secondPage;
    try {
      return await steps();
    } finally {
      this.page = firstPage;
    }
  }

  // Runs the given steps against each device in turn, saying which one a
  // failure came from.
  async onEachDevice(steps) {
    const devices = [
      ['first device', steps],
      ['second device', () => this.onSecondDevice(steps)],
    ];
    for (const [name, run] of devices) {
      try {
        await run();
      } catch (e) {
        e.message = `On the ${name}: ${e.message}`;
        throw e;
      }
    }
  }

  // One round of syncing through the scenario's own CouchDB database: each
  // device pushes its changes, and then each pulls, so both end up with
  // everything. PouchDB's own replication does it, as the app's sync will.
  async syncDevices() {
    this.remoteDbUrl = this.remoteDbUrl || (await createScenarioDb());
    await this.ensureAppLoaded();
    for (const direction of ['to', 'from']) {
      for (const page of [this.page, this.secondPage]) {
        await page.evaluate(
          async (url, auth, direction) => {
            const db = window.__budgetDb;
            const remote = new db.constructor(url, { auth });
            await db.replicate[direction](remote);
          },
          this.remoteDbUrl,
          COUCHDB_AUTH,
          direction
        );
      }
    }
  }

  // The family's shared login: a CouchDB user made for the scenario.
  async ensureSyncUser() {
    this.syncUser = this.syncUser || (await createScenarioUser());
    return this.syncUser;
  }

  // Signs this device in through the Settings screen, with the user's own
  // password unless another is given.
  async signInToSync({ name, password }) {
    await this.openApp('/settings');
    const fields = {
      '#sync-server': BROWSER_COUCHDB_URL,
      '#sync-username': name,
      '#sync-password': password,
    };
    for (const [selector, value] of Object.entries(fields)) {
      // Set rather than typed, since the server and username come prefilled.
      await this.page.$eval(
        selector,
        (el, v) => {
          el.value = v;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        },
        value
      );
    }
    await this.clickNamedButton('save');
  }

  // As signInToSync, for a sign-in that succeeds: the app goes back to the
  // budget and syncs live from then on.
  async signInAndSync(user) {
    await this.signInToSync(user);
    await this.waitForBudgetOverview();
    this.pagesSyncingLive.add(this.page);
  }

  // Live sync has no "done", so this waits until both devices hold the same
  // documents.
  async waitForDevicesToMatch() {
    const ids = (page) =>
      page.evaluate(async () =>
        (await window.__budgetDb.allDocs()).rows.map((row) => row.id).join()
      );
    const deadline = Date.now() + 10000;
    while ((await ids(this.page)) !== (await ids(this.secondPage))) {
      if (Date.now() > deadline) {
        throw new Error('The two devices did not sync within 10 seconds.');
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  // The error banner under the screen's header, by its title.
  async waitForError(title) {
    try {
      await this.page.waitForFunction(
        (t) =>
          [...document.querySelectorAll('[role="alert"] .error-title')].some(
            (el) => el.textContent.trim() === t
          ),
        { timeout: 5000 },
        title
      );
    } catch (e) {
      const shown = await this.page.evaluate(() => {
        const alert = document.querySelector('[role="alert"]');
        return alert ? `"${alert.textContent.trim()}"` : 'no error';
      });
      throw new Error(
        `Expected the error "${title}", but the screen shows ${shown}`
      );
    }
  }

  // Checks that no error has shown since the page loaded, even one that has
  // since gone.
  async assertNoErrorWasShown() {
    const shown = await this.page.evaluate(() => window.__errorsShown);
    assert.deepStrictEqual(
      shown,
      [],
      `Expected no error, but the app showed ${shown.map((t) => `"${t}"`).join(', ')}`
    );
  }

  // Changes the family's password, as another device would.
  async changeSyncPassword() {
    this.syncUser = await changeScenarioUserPassword(this.syncUser);
  }

  // Signs this device out at the server, as if its session had expired.
  async endSyncSession() {
    const status = await this.page.evaluate(
      async (url) =>
        (await fetch(`${url}/_session`, { method: 'DELETE', credentials: 'include' }))
          .status,
      BROWSER_COUCHDB_URL
    );
    assert.strictEqual(status, 200, `Ending the sync session answered ${status}`);
  }

  // The server this device last signed in to, as the app saved it.
  async readSavedSyncServer() {
    await this.ensureAppLoaded();
    return this.page.evaluate(() => localStorage.getItem('sync.server'));
  }

  // Waits for an element whose whole text is the given text.
  async waitForText(text) {
    try {
      await this.page.waitForFunction(hasElementWithText, { polling: 100 }, text);
    } catch (e) {
      throw new Error(`Expected to see "${text}", but it is not on screen.`);
    }
  }

  // The app has loaded and its network has gone quiet, so anything it was
  // going to show has been shown.
  async assertNoText(text) {
    if (await this.page.evaluate(hasElementWithText, text)) {
      throw new Error(`Expected not to see "${text}", but it is on screen.`);
    }
  }

  // Resolves once the service worker is not just registered but activated and
  // in charge of the page. A worker only becomes a client's controller after
  // it activates, which happens after its install step has finished
  // precaching, so by this point the app shell is on disk and the network can
  // be taken away.
  async waitForServiceWorkerControl() {
    // Poll on a timer rather than waitForFunction's default animation frames,
    // which Chrome throttles heavily on a page that is never visible.
    const controlled = () =>
      this.page.waitForFunction(
        () => navigator.serviceWorker.controller !== null,
        { timeout: 15000, polling: 100 }
      );

    try {
      await controlled();
    } catch (e) {
      // Activated is not the same as in charge: a worker takes over a page
      // that was already open only once it claims clients, and whether that
      // has happened yet is a race. A reload settles it, since an activated
      // worker controls the page it serves.
      await this.page.reload({ waitUntil: 'networkidle0' });
      try {
        await controlled();
      } catch (e2) {
        throw new Error(
          'No service worker took control of the page, even after a reload, ' +
            'so there is nothing to serve the app once the network goes away.'
        );
      }
    }
  }

  async openApp(hashPath) {
    // Changing only the hash is a same-document navigation, so page.goto on
    // its own would leave the already-running app mounted. Every step that
    // opens a path starts a flow there, so always load the app afresh.
    // A device that syncs live always has its changes feed open, so its
    // network never goes quiet, and the page's load has to do.
    const waitUntil = this.pagesSyncingLive.has(this.page)
      ? 'load'
      : 'networkidle0';
    const wasOnApp = this.page.url().startsWith(BASE_URL);
    await this.page.goto(`${BASE_URL}/#${hashPath}`, { waitUntil });
    if (wasOnApp) {
      await this.page.reload({ waitUntil });
    }
  }

  async ensureAppLoaded() {
    if (!this.page.url().startsWith(BASE_URL)) {
      await this.openApp('/');
    }
    await this.page.waitForFunction(() => window.__budgetDb);
  }

  // Insert a document directly into the app's PouchDB (test seeding).
  async seed(doc) {
    await this.ensureAppLoaded();
    await this.page.evaluate((d) => window.__budgetDb.put(d), doc);
  }

  // Reloads the app once with every write after the first failing, among the
  // documents whose IDs contain the given one: a category or recurring expense,
  // and the transactions whose fixed IDs name it. As if the app had stopped
  // after that first write. The
  // database is patched as the app hands it to the test hook, which is the
  // same instance the app writes through.
  async launchStoppingAfterFirstWrite(sourceId) {
    const { identifier } = await this.page.evaluateOnNewDocument((id) => {
      let writes = 0;
      Object.defineProperty(window, '__budgetDb', {
        configurable: true,
        set(db) {
          const put = db.put.bind(db);
          db.put = (doc, ...rest) => {
            if (String(doc._id).includes(id) && ++writes > 1) {
              return Promise.reject(new Error('The app stopped'));
            }
            return put(doc, ...rest);
          };
          Object.defineProperty(window, '__budgetDb', {
            configurable: true,
            writable: true,
            value: db,
          });
        },
      });
    }, sourceId);
    try {
      await this.page.reload({ waitUntil: 'networkidle0' });
      await this.page.waitForSelector('h2');
    } finally {
      await this.page.removeScriptToEvaluateOnNewDocument(identifier);
    }
  }

  // The document as the app stored it.
  async readDoc(id) {
    await this.ensureAppLoaded();
    return this.page.evaluate((docId) => window.__budgetDb.get(docId), id);
  }

  // Changes fields of a document already seeded, keeping the rest.
  async updateSeededDoc(id, changes) {
    await this.ensureAppLoaded();
    await this.page.evaluate(
      async (docId, c) => {
        const doc = await window.__budgetDb.get(docId);
        await window.__budgetDb.put({ ...doc, ...c });
      },
      id,
      changes
    );
  }

  async seedAccount(name) {
    const id = `a-${randomUUID()}`;
    await this.seed({ _id: id, name });
    this.accountIds[name] = id;
    return id;
  }

  async seedCategory(name, { budgeted, balance, refilled }) {
    const id = `c-${randomUUID()}`;
    await this.seed({ _id: id, name, budgeted, refilled });
    this.categoryIds[name] = id;
    this.lastCategoryId = id;
    if (balance) {
      await this.setCategoryBalance(id, balance);
    }
    return id;
  }

  // A category as the app leaves it right after refilling: its balance is
  // that month's refill of the budgeted amount.
  async seedRefilledCategory(name, { budgeted, refilled }) {
    const id = await this.seedCategory(name, { budgeted, refilled });
    await this.seedRefill({
      categoryId: id,
      amount: budgeted,
      day: `${refilled}-01`,
    });
    return id;
  }

  // A category's balance is summed from its transactions, so this sizes a
  // "Starting balance" transaction to make the sum come to the given cents,
  // whatever the transactions seeded so far add up to. The app never makes
  // one; it stands for whatever history would have left that balance.
  async setCategoryBalance(categoryId, cents) {
    await this.ensureAppLoaded();
    await this.page.evaluate(
      async (categoryId, cents, timestamp) => {
        const db = window.__budgetDb;
        const _id = `t-${categoryId}-start`;
        const { rows } = await db.allDocs({
          startkey: 't-',
          endkey: 't.',
          include_docs: true,
        });
        const existing = rows.find((row) => row.id === _id);
        const others = rows
          .filter((row) => row.id !== _id)
          .reduce((sum, { doc }) => sum + (doc.categoryAmounts[categoryId] || 0), 0);
        const amount = -cents - others;
        await db.put({
          ...(existing ? existing.doc : { _id, who: 'Starting balance', timestamp }),
          amountTotal: amount,
          categoryAmounts: { [categoryId]: amount },
        });
      },
      categoryId,
      cents,
      timestampDaysAgo(1)
    );
  }

  // The account named, seeded if the scenario has not seeded it itself.
  async ensureAccount(name) {
    return this.accountIds[name] || this.seedAccount(name);
  }

  // As ensureAccount; a category seeded here has $100.00 budgeted and this
  // month's $100.00 refill. "This month" is the browser's, frozen or not, so
  // the refill's date doesn't depend on when the suite runs.
  async ensureCategory(name) {
    return (
      this.categoryIds[name] ||
      this.seedRefilledCategory(name, {
        budgeted: 10000,
        refilled: this.frozenDate
          ? this.frozenDate.slice(0, 7)
          : yearMonthMonthsAgo(0),
      })
    );
  }

  async seedTransaction({ who, accountId, categoryId, amountTotal, timestamp }) {
    await this.seed({
      _id: `t-${randomUUID()}`,
      who,
      accountId,
      amountTotal,
      categoryAmounts: { [categoryId]: amountTotal },
      timestamp,
    });
  }

  // A refill as the app records one: the ID fixed by category and month, no
  // account, and a negative amount, since it is money into the category.
  async seedRefill({ categoryId, amount, day }) {
    await this.seed({
      _id: `t-${categoryId}-${day.slice(0, 7)}`,
      who: 'Monthly refill',
      amountTotal: -amount,
      categoryAmounts: { [categoryId]: -amount },
      timestamp: timestampForDay(day),
    });
  }

  // A recurring expense already set up before the scenario starts, so a
  // scenario about catching up does not have to walk the expense flow first.
  async seedRecurringTransaction({
    who,
    accountId,
    categoryId,
    amountTotal,
    nextDue,
  }) {
    this.lastRecurringId = `r-${randomUUID()}`;
    await this.seed({
      _id: this.lastRecurringId,
      who,
      accountId,
      amountTotal,
      categoryAmounts: { [categoryId]: amountTotal },
      recurs: 'monthly',
      nextDue,
    });
  }

  // How many documents of one type (by _id prefix) the app's database holds.
  async countDocs(prefix) {
    await this.ensureAppLoaded();
    return this.page.evaluate(async (p) => {
      const response = await window.__budgetDb.allDocs({
        startkey: `${p}-`,
        endkey: `${p}-\ufff0`,
      });
      return response.rows.length;
    }, prefix);
  }

  // The bottom bar is part of every screen of the running app, so the app
  // has to be open before a tab can be tapped.
  async openTab(label) {
    await this.ensureAppLoaded();
    await this.page.waitForSelector('#button-row .tab');
    const tabs = await this.page.evaluate(() =>
      [...document.querySelectorAll('#button-row .tab')].map((el) =>
        el.textContent.trim()
      )
    );
    if (!tabs.includes(label)) {
      throw new Error(
        `There is no "${label}" tab in the bottom bar; it has: ${tabs.join(', ')}`
      );
    }
    await this.clickByText('#button-row .tab', label);
  }

  // Buttons rendered by Button.svelte have ids like "button-next".
  async clickNamedButton(name) {
    await this.page.click(`#button-${name}`);
  }

  async clickByText(selector, text) {
    await this.page.waitForFunction(
      (sel, t) =>
        [...document.querySelectorAll(sel)].some(
          (el) => el.textContent.trim() === t
        ),
      {},
      selector,
      text
    );
    await this.page.evaluate(
      (sel, t) => {
        [...document.querySelectorAll(sel)]
          .find((el) => el.textContent.trim() === t)
          .click();
      },
      selector,
      text
    );
  }

  // As clickByText, but with a real mouse click. A handler that opens a
  // prompt() blocks the page's JavaScript until the dialog is answered, which
  // would deadlock the evaluate call that clickByText clicks from.
  async clickElementWithText(selector, text) {
    await this.page.waitForFunction(
      (sel, t) =>
        [...document.querySelectorAll(sel)].some(
          (el) => el.textContent.trim() === t
        ),
      {},
      selector,
      text
    );
    const handle = await this.page.evaluateHandle(
      (sel, t) =>
        [...document.querySelectorAll(sel)].find(
          (el) => el.textContent.trim() === t
        ),
      selector,
      text
    );
    await handle.asElement().click();
  }

  async openCategoryDetails(name) {
    await this.openApp('/budget');
    await this.waitForBudgetOverview();
    await this.clickByText('.category-list .category-name', name);
    await this.waitForHeadingStartingWith(name);
  }

  // The review screen's date is a native date input, so set it directly and
  // fire the change event the screen listens for.
  async setReviewDate(dateString) {
    await this.page.$eval(
      'input[type="date"]',
      (el, value) => {
        el.value = value;
        el.dispatchEvent(new Event('change', { bubbles: true }));
      },
      dateString
    );
  }

  async turnOnRepeatsMonthly() {
    try {
      await this.page.waitForSelector('#repeats-monthly', { timeout: 5000 });
    } catch (e) {
      throw new Error('The review screen has no "Repeats monthly" switch.');
    }
    await this.page.click('#repeats-monthly');
  }

  // Renaming is still a browser prompt(), so answer the next one. Register
  // this before the click that opens it.
  answerNextPrompt(text) {
    this.page.once('dialog', (dialog) => dialog.accept(text));
  }

  // The account and category detail views hang their actions off one menu.
  async openDetailMenu() {
    await this.page.click('header button[aria-haspopup="true"]');
    await this.page.waitForSelector('[role="menu"]');
  }

  // The budget overview is headed by the current month rather than by a
  // fixed word, so "we are back on it" is a question about the envelope
  // list rather than about the heading.
  async waitForBudgetOverview() {
    await this.page.waitForSelector('.category-list');
  }

  async waitForHeadingStartingWith(prefix) {
    await this.page.waitForFunction(
      (p) =>
        [...document.querySelectorAll('h2')].some((h) =>
          h.textContent.trim().startsWith(p)
        ),
      {},
      prefix
    );
  }

  // AmountInput builds the amount from typed digits: "50000" shows as 500.00.
  async typeIntoAmountInput(cents) {
    const input = await this.page.waitForSelector('input[type="tel"]');
    await input.click();
    await input.type(String(cents));
  }

  // The date, payee and amount of each row of the transaction list on
  // screen, top to bottom.
  async readTransactionRows() {
    return this.page.evaluate(() =>
      [...document.querySelectorAll('.transaction-row')].map((row) => ({
        date: row.querySelector('.transaction-date').textContent.trim(),
        who: row.querySelector('.transaction-who').textContent.trim(),
        amount: row.querySelector('.transaction-amount').textContent.trim(),
      }))
    );
  }

  // Waits for a row showing whichever of these are given: the amount (as the
  // app formats it, e.g. "$1,200.00"), the payee, and the compact date (e.g.
  // "3/1/26").
  async waitForTransactionRow({ amount, who, date }) {
    try {
      await this.page.waitForFunction(
        (amt, payee, dt) =>
          [...document.querySelectorAll('.transaction-row')].some(
            (row) =>
              (!amt || row.querySelector('.transaction-amount').textContent.trim() === amt) &&
              (!payee || row.querySelector('.transaction-who').textContent.trim() === payee) &&
              (!dt || row.querySelector('.transaction-date').textContent.trim() === dt)
          ),
        { timeout: 5000 },
        amount || null,
        who || null,
        date || null
      );
    } catch (e) {
      const rows = await this.readTransactionRows();
      const shown =
        rows.length === 0
          ? 'no transactions'
          : rows.map((r) => `${r.date} "${r.who}" ${r.amount}`).join(', ');
      throw new Error(
        `Expected a${amount ? ` ${amount}` : ''}${who ? ` "${who}"` : ''} transaction` +
          `${date ? ` dated ${date}` : ''}, but the list shows ${shown}`
      );
    }
  }

  // The opposite of waitForTransactionRow: fails if a row matching whichever
  // of these are given is on screen. Every screen renders the list only
  // once its transactions have loaded, so waiting for the list is enough.
  async assertNoTransactionRow({ amount, who, date }) {
    await this.page.waitForSelector('.transaction-list');
    const rows = await this.readTransactionRows();
    const unwanted = rows.find(
      (row) =>
        (!amount || row.amount === amount) &&
        (!who || row.who === who) &&
        (!date || row.date === date)
    );
    if (unwanted) {
      throw new Error(
        `Expected no${amount ? ` ${amount}` : ''}${who ? ` "${who}"` : ''} ` +
          `transaction${date ? ` dated ${date}` : ''}, ` +
          `but the list shows ${unwanted.date} "${unwanted.who}" ${unwanted.amount}`
      );
    }
  }

  // Opens the transaction the given amount identifies, from whichever list
  // is on screen.
  async openTransaction(amount) {
    await this.waitForTransactionRow({ amount });
    await this.page.evaluate((amt) => {
      [...document.querySelectorAll('.transaction-row')]
        .find(
          (row) =>
            row.querySelector('.transaction-amount').textContent.trim() === amt
        )
        .click();
    }, amount);
    try {
      await this.page.waitForSelector('.transaction-detail', { timeout: 5000 });
    } catch (e) {
      throw new Error(
        `Opening the ${amount} transaction led to no transaction screen.`
      );
    }
  }

  // Everything the transaction screen shows, so one step can check it all and
  // say what was wrong.
  async readTransactionDetail() {
    return this.page.evaluate(() => {
      const textOf = (selector) => {
        const element = document.querySelector(selector);
        return element ? element.textContent.trim() : null;
      };
      return {
        who: textOf('.payee'),
        amount: textOf('.total'),
        account: textOf('.account-value'),
        date: textOf('.date-value'),
        note: textOf('.note-value'),
        // Each tag reads "Groceries · $12.34".
        categories: [...document.querySelectorAll('.category-tag')].map((tag) =>
          tag.textContent.trim()
        ),
      };
    });
  }

  // The next due date, payee and amount of each row of the recurring list on
  // screen, top to bottom.
  async readRecurringRows() {
    return this.page.evaluate(() =>
      [...document.querySelectorAll('.recurring-row')].map((row) => ({
        nextDue: row.querySelector('.recurring-next-due').textContent.trim(),
        who: row.querySelector('.recurring-who').textContent.trim(),
        amount: row.querySelector('.recurring-amount').textContent.trim(),
      }))
    );
  }

  // As waitForTransactionRow, over the recurring list; the date here is the
  // next due date, e.g. "4/1/26".
  async waitForRecurringRow({ amount, nextDue }) {
    try {
      await this.page.waitForFunction(
        (amt, due) =>
          [...document.querySelectorAll('.recurring-row')].some(
            (row) =>
              row.querySelector('.recurring-amount').textContent.trim() ===
                amt &&
              (!due ||
                row.querySelector('.recurring-next-due').textContent.trim() ===
                  due)
          ),
        { timeout: 5000 },
        amount,
        nextDue || null
      );
    } catch (e) {
      throw new Error(
        `Expected a ${amount} recurring expense` +
          `${nextDue ? ` next due ${nextDue}` : ''}, ` +
          `but the screen shows ${this.describeRecurringRows(
            await this.readRecurringRows()
          )}`
      );
    }
  }

  // Waits for such a row to be gone rather than reading once, since hiding
  // the list is a render away from the click that asked for it.
  async waitForNoRecurringRow({ amount }) {
    try {
      await this.page.waitForFunction(
        (amt) =>
          ![...document.querySelectorAll('.recurring-row')].some(
            (row) =>
              row.querySelector('.recurring-amount').textContent.trim() === amt
          ),
        { timeout: 5000 },
        amount
      );
    } catch (e) {
      throw new Error(
        `Expected no ${amount} recurring expense, but the screen shows ` +
          this.describeRecurringRows(await this.readRecurringRows())
      );
    }
  }

  // Opens the recurring expense the given amount identifies, from the list on
  // the Transactions screen.
  async openRecurringExpense(amount) {
    await this.waitForRecurringRow({ amount });
    await this.page.evaluate((amt) => {
      [...document.querySelectorAll('.recurring-row')]
        .find(
          (row) =>
            row.querySelector('.recurring-amount').textContent.trim() === amt
        )
        .click();
    }, amount);
  }

  // Everything the recurring expense screen shows, so one step can check it
  // all and say what was wrong.
  async readRecurringDetail() {
    return this.page.evaluate(() => {
      const textOf = (selector) => {
        const element = document.querySelector(selector);
        return element ? element.textContent.trim() : null;
      };
      return {
        who: textOf('.payee'),
        amount: textOf('.total'),
        repeats: textOf('.repeats-value'),
        nextDue: textOf('.next-due-value'),
        // Each tag reads "Housing · $1,200.00".
        categories: [...document.querySelectorAll('.category-tag')].map((tag) =>
          tag.textContent.trim()
        ),
      };
    });
  }

  // As answerNextPrompt, for the confirm() a delete opens.
  acceptNextConfirm() {
    this.page.once('dialog', (dialog) => dialog.accept());
  }

  describeRecurringRows(rows) {
    return rows.length === 0
      ? 'no recurring expenses'
      : rows.map((r) => `${r.nextDue} "${r.who}" ${r.amount}`).join(', ');
  }

  async readRemainingShownFor(categoryName) {
    return this.page.evaluate((name) => {
      const rows = [...document.querySelectorAll('.category-list .category-row')];
      for (const row of rows) {
        const link = row.querySelector('.category-name');
        if (link && link.textContent.trim() === name) {
          return row
            .querySelector('.category-available')
            .textContent.replace(/\s+/g, '');
        }
      }
      return null;
    }, categoryName);
  }

  async waitForRemainingShown(categoryName, formattedDollars) {
    const expected = `$${formattedDollars}`;
    try {
      await this.page.waitForFunction(
        (name, exp) => {
          const rows = [...document.querySelectorAll('.category-list .category-row')];
          return rows.some((row) => {
            const link = row.querySelector('.category-name');
            return (
              link &&
              link.textContent.trim() === name &&
              row
                .querySelector('.category-available')
                .textContent.replace(/\s+/g, '') === exp
            );
          });
        },
        { timeout: 5000 },
        categoryName,
        expected
      );
    } catch (e) {
      const actual = await this.readRemainingShownFor(categoryName);
      throw new Error(
        `Expected budget overview to show "${categoryName}" with ${expected} remaining, ` +
          (actual === null
            ? 'but that category is not shown'
            : `but it shows ${actual}`)
      );
    }
  }

  async close() {
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
      this.page = null;
      this.secondPage = null;
    }
    if (this.remoteDbUrl) {
      await deleteScenarioDb(this.remoteDbUrl);
      this.remoteDbUrl = null;
    }
    if (this.syncUser) {
      await deleteScenarioUser(this.syncUser);
      this.syncUser = null;
    }
  }
}

setWorldConstructor(CustomWorld);
