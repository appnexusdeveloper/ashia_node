# EJS view conventions (Blade -> EJS). Binding for every view agent.

Views live in `backend/src/views/**.ejs`; `resources/views/a/b.blade.php` -> `src/views/a/b.ejs`.
Rendering is done by `src/helpers/viewEngine.js` (EJS `async: true`, `with(locals)` enabled, `root`/`views` = `src/views`).
Controllers call `res.render('screens/page', {module, mod, ...})` exactly like Laravel `view('screens.page', [...])`
(dots OR slashes accepted in the name). Status: `res.status(404).render('auth/denied', {code: 404})`.

## 1. Output / escaping
| Blade | EJS |
|---|---|
| `{{ $x }}` | `<%= x %>` (escape = Blade `e()`: `& < > " '` -> `&amp; &lt; &gt; &quot; &#039;`; null/undefined/false -> `''`, true -> `1`) |
| `{!! $x !!}` | `<%- x %>` |
| `{{ $a ?? 'd' }}` | `<%= a ?? 'd' %>` (for a variable that may be NOT passed by the controller use `locals.a ?? 'd'` - a bare undefined identifier throws ReferenceError) |
| `@php ... @endphp` / `@php($x = 1)` | `<% ... %>`; declare with `const/let/var` (view-level `$code = $code ?? 403` -> `<% const code = locals.code ?? 403 %>`) |
| `@if/@elseif/@else/@endif` | `<% if (..) { %> ... <% } else if (..) { %> ... <% } else { %> ... <% } %>` |
| `@foreach ($a as $k => $v)` | `<% for (const [k, v] of Object.entries(a)) { %>` (objects) / `<% a.forEach((v, k) => { %> ... <% }) %>` (arrays; NOTE no `await` inside forEach callbacks - use `for (const [k, v] of a.entries())`) |
| `$loop->first/last/index/iteration` | compute from the index: `i === 0`, `i === a.length - 1`, `i`, `i + 1` |
| `@forelse` | `if (a.length) { for... } else { ... }` |
| `@isset($x)` / `@empty($x)` | `locals.x !== undefined && locals.x !== null` / PHP-empty semantics: use `empty(x)` (helper, see below) |
| `@selected(c)` `@checked(c)` `@disabled(c)` | `<%- c ? 'selected' : '' %>` (`checked`, `disabled` likewise) |
| `@class([...])` | `<%- classes(['a', {'b': cond}]) %>` |
| `@csrf` | `<%- csrf_field() %>` -> `<input type="hidden" name="_token" value="TOKEN" autocomplete="off">` |
| `@method('PUT')` | `<%- method_field('PUT') %>` -> `<input type="hidden" name="_method" value="PUT">` |
| `@can('x')..@endcan` | `<% if (can('x')) { %> ... <% } %>`; `@cannot` -> `!can(..)`; `@auth` -> `<% if (auth_user) { %>`; `@guest` -> `!auth_user` |
| `@error('email') {{ $message }} @enderror` | `<% if (errors.has('email')) { const message = errors.first('email'); %> ... <% } %>` |
| `<x-icon name="home" style="..." class="x"/>` | `<%- icon('home', {style: '...', class: 'x'}) %>` (`:name="$i"` -> `icon(i, {...})`). Output is identical to `components/icon.blade.php`. |
| `{{ json }}` in attributes | build with `JSON.stringify` and `<%= %>` |

## 2. Includes
`@include('partials.sidebar', ['dark' => false])` -> `<%- await include('partials/sidebar', {dark: false}) %>`
(path relative to `src/views`, no extension; the parent's variables ARE inherited, like Blade). `await` is mandatory.

## 3. Layouts (`@extends` / `@section` / `@yield`)
A child view picks its layout with `layout()` and fills sections. Layouts are ordinary `.ejs` files that read sections.
The engine renders the child first, then the layout (with all sections collected so far), repeatedly while a layout declares another layout
(admin -> base), exactly the Blade order.

Child view (`@extends('layouts.admin')`):
```ejs
<% layout('layouts/admin') %>
<% section('title', screen.title) %>              <%# @section('title', 'x')  (inline string section) %>
<% begin('content', __output) %>                  <%# @section('content') %>
  ...html...
<% __output = end(__output) %>                    <%# @endsection %>
```
**Block sections MUST be written exactly as `<% begin('name', __output) %> ... <% __output = end(__output) %>`**
(`__output` is EJS' own output buffer; `end()` cuts the captured text out of it and stores it). Blocks may be nested and may contain
`include`s and scriptlets. Whitespace/newlines inside the block are kept as written.

Layout file (`layouts/base.ejs` = `layouts/base.blade.php`):
```ejs
<title><%- yieldContent('title', 'ASHIA Logistics') %> · Super Admin Portal</title>   <%# @yield('title','..') %>
<body class="<%- yieldContent('body-class') %>">
<%- yieldContent('body') %>                         <%# @yield('body') %>
```
Rules (exactly Blade's semantics):
* `@yield(...)` ALWAYS maps to `<%- yieldContent(name, default) %>` (raw output, like Blade). Never use `<%= %>` for yield.
* `section('x', 'string')` stores the string HTML-escaped (Blade does `e($content)` for inline sections); block sections are stored raw.
* A layout declares its own parent with `<% layout('layouts/base') %>` at the top and fills `body` via `begin('body', __output)...end`.
* `layout()` may be called anywhere in the view (not necessarily first).
* `hasSection('x')` -> bool. `@yield('x')` with no default -> `yieldContent('x')` returns `''`.
* `@push('scripts') ... @endpush` -> `<% begin('scripts', __output, 'push') %>...<% __output = end(__output) %>`; `@stack('scripts')` -> `<%- stack('scripts') %>`. (`'prepend'` also accepted.)
* `$__env->yieldContent('page')` -> `yieldContent('page')`.
* Views with NO layout (partials, standalone pages) simply render.

## 4. Globals available in every template (bare identifiers)
`route(name, params?, absolute=true)`, `url(path?)` (no arg -> object with `.current()`, `.previous()`, `.full()`, stringifies to the root URL), `url_current()`, `asset(path)`, `vite([entries])` (emit with `<%- vite([...]) %>`), `csrf_token()`, `csrf_field()`, `method_field(m)`,
`session(key, default?)` (flash + session data), `errors` (`any()`, `first(key?)`, `has(key)`, `get(key)`, `all()`), `old(key, default?)`, `auth_user` (user or null) + `auth()` ({user(), id(), check()}),
`can(ability, ...args)`, `icon(name, attrs?)`, `e(v)`, `request` (callable AND object: `request().query()`, `request.query(key?)`, `.only(keys)`, `.input(k,d)`, `.is('admin/*')`, `.routeIs('screen')`, `.path()`, `.url()`, `.fullUrl()`, `.ip()`, `.method()`),
`Route.has(name)`, `Route.currentRouteName()`, `today()`, `now()` (dayjs), `config(key, default?)`, `__(key, replace?)`, `app_locale()` (= `app()->getLocale()`), `empty(v)` (PHP empty), `classes(...)`, `Str` ({random, limit, slug, ucfirst, upper, lower, title}),
`Portal`, `Access`, `Mock`, `Fmt`, `Geo`, `B`, `Metrics` (support modules, resolved lazily: a missing module resolves to `undefined`).
Anything else a view needs comes from the controller's locals (`module`, `mod`, `slug`, `screen`, `dash`, `code`, `email`, `token`...).
Any `lodash`-like PHP helper (`number_format`, ...) -> `require('../utils/php')` inside the view only if unavoidable; prefer `Fmt`.

## 5. Misc
* Do not put DB work in views unless unavoidable; `<% const x = await Model.find() %>` is allowed.
* `<%# comment %>` for Blade `{{-- --}}`.
* Keep `@vite(['resources/css/app.css','resources/js/app.js'])` as `<%- vite(['resources/css/app.css', 'resources/js/app.js']) %>`.
* Never use `<%_ _%>`/`-%>` whitespace trimming unless the Blade output had the same trimming (Blade keeps newlines after directives... EJS keeps them after `%>` too).
