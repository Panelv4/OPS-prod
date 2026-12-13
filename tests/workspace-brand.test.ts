import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  OpsPilotLogo,
  workspaceBrandInitials,
} from "../src/components/brand/OpsPilotLogo";
import WhiteLabelPage from "../src/app/white-label/page";

function logo(brandName?: string | null, truncate = false) {
  return renderToStaticMarkup(
    React.createElement(OpsPilotLogo, { brandName, truncate }),
  );
}

test("default logo preserves OpsPilot, including a workspace literally named OpsPilot", () => {
  for (const name of [undefined, null, "", "   ", "OpsPilot", " opspilot "]) {
    const markup = logo(name);
    assert.match(markup, /aria-label="OpsPilot"/);
    assert.match(markup, /Ops<span[^>]*>Pilot<\/span>/);
    assert.match(markup, /<path/);
    assert.doesNotMatch(markup, /<text/);
  }
});

test("custom workspaces use their name and a neutral monogram, not the OpsPilot icon", () => {
  const markup = logo("Cedar Studio");
  assert.match(markup, /aria-label="Cedar Studio"/);
  assert.match(markup, /title="Cedar Studio"/);
  assert.match(markup, /<text[^>]*>CS<\/text>/);
  assert.doesNotMatch(markup, /<path/);
  assert.doesNotMatch(markup, /OpsPilot/);
});

test("monograms handle single, Unicode and punctuation-only names", () => {
  assert.equal(workspaceBrandInitials("Cedar"), "CE");
  assert.equal(workspaceBrandInitials("Élan Studio"), "ÉS");
  assert.equal(workspaceBrandInitials("  Cedar   Studio  "), "CS");
  assert.equal(workspaceBrandInitials("---"), "W");
  assert.equal(workspaceBrandInitials(""), "W");
});

test("long names can truncate in navigation without truncating printable headers", () => {
  const name = "An unusually long but valid agency workspace name";
  assert.match(logo(name, true), /class="[^"]*\btruncate\b/);
  assert.doesNotMatch(logo(name), /class="[^"]*\btruncate\b/);
  assert.match(logo(name), new RegExp(name));
});

test("workspace names are rendered as text, not markup", () => {
  const markup = logo('<script>alert("x")</script>');
  assert.doesNotMatch(markup, /<script>/);
  assert.match(markup, /&lt;script&gt;/);
});

test("white-label enquiry page links to the demo and mail without claiming live checkout", () => {
  const markup = renderToStaticMarkup(React.createElement(WhiteLabelPage));
  assert.match(markup, /href="\/demo"/);
  assert.match(markup, /href="mailto:OpsPilot\.admin@gmail\.com\?subject=White-label%20workspace%20enquiry"/);
  assert.match(markup, /No live checkout on this page/);
  assert.match(markup, /No external client portal/);
});
