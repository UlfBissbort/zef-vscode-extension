# +++
# ET.PythonFile('🍃-72cc465a72e4267e4891',
#   tag_=[],
#   created=Time('2026-11-06 09:27:37 +0800')
# )
# +++

"""Every static figure from the handson-qm notebooks, as figspec builders.

Each builder takes the notebook namespace right after its cell ran and returns
a figure spec. Only the plotting is re-expressed; all data comes from the
notebook's own computation.

Color policy used for the port:
- Black reference curves (potentials, classical predictions, zero lines) are
  the neutral role; gray envelopes are the muted role.
- Colors that only distinguish quantities become palette entries, mapped
  consistently: steelblue 0, coral 1, seagreen 2, darkorchid 4, goldenrod 8,
  tab10 colors to their own index. Themes choose readable values for these.
- Colors with a meaning of their own stay literal (red forbidden regions).
"""
import numpy as np

from figspec import (axis, band, bars, figure, heatmap, hline, line, literal, palette, panel, points, role,
                     surface, vline)

NEUTRAL, MUTED = role('neutral'), role('muted')
STEELBLUE, CORAL, SEAGREEN, ORCHID, GOLDENROD = (palette(i) for i in (0, 1, 2, 4, 8))
SMALL = {'size': 'small'}
FIGURES = []


def builder(notebook, marker, name):
    """Register a builder for the cell in `notebook` whose source contains `marker`."""
    def register(function):
        FIGURES.append({'notebook': notebook, 'marker': marker, 'name': name, 'build': function})
        return function
    return register


def zero():
    return hline(0, color=NEUTRAL, width=0.3)


# ── 01 Harmonic oscillator dynamics ───────────────────────────────────────────

@builder('01', "plt.title('Harmonic oscillator potential')", '01_potential')
def potential(ns):
    x, V = ns['x'], ns['V']
    return figure([panel([line(x, V, color=NEUTRAL)], title='Harmonic oscillator potential',
                         xlabel='x', ylabel='V(x)', ylim=(0, 30), grid=True)], size=(8, 3))


@builder('01', 'Initial wave packet in the harmonic potential', '01_initial_packet')
def initial_packet(ns):
    x, V, psi_0, L = ns['x'], ns['V'], ns['psi_0'], ns['L']
    density = np.abs(psi_0) ** 2
    return figure([panel([
        line(x, V, color=NEUTRAL, width=1, label='V(x)'),
        band(x, density, 0, color=STEELBLUE, opacity=0.5, axis='y2', label=r'$|\psi|^2$'),
        line(x, density, color=STEELBLUE, axis='y2'),
    ], title='Initial wave packet in the harmonic potential', xlabel='x', xlim=(-L, L),
        y=axis('V(x)', (0, 30), color=NEUTRAL), y2=axis(r'$|\psi(x,0)|^2$', color=STEELBLUE))], size=(8, 4))


@builder('01', 'Position expectation value vs. time', '01_position')
def position(ns):
    t = ns['t_eval']
    return figure([panel([
        line(t, ns['x_expect'], color=STEELBLUE, width=2, label=r'$\langle x \rangle$ (quantum)'),
        line(t, ns['x_classical'], color=NEUTRAL, width=1, dash='dashed', opacity=0.6,
             label=r'$x_0 \cos(\omega t)$ (classical)'),
        hline(0, color=NEUTRAL, width=0.5),
    ], title='Position expectation value vs. time', xlabel='Time', ylabel=r'$\langle x \rangle$',
        grid=True, legend=True)], size=(9, 4))


@builder('01', 'Momentum expectation value vs. time', '01_momentum')
def momentum(ns):
    t = ns['t_eval']
    return figure([panel([
        line(t, ns['p_expect'], color=CORAL, label=r'$\langle p \rangle$ (quantum)'),
        line(t, ns['p_classical'], color=NEUTRAL, width=0.8, dash='dashed', opacity=0.7,
             label=r'$-m\omega x_0 \sin(\omega t)$ (classical)'),
    ], title='Momentum expectation value vs. time', xlabel='Time', ylabel=r'$\langle p \rangle$',
        grid=True, legend=True)], size=(8, 4.5))


@builder('01', 'Width oscillation vs. grid density', '01_grid_convergence')
def grid_convergence(ns):
    densities, variations, sigma = ns['test_densities'], ns['variations'], ns['sigma']
    log_dx = np.log10([sigma / d for d in densities])
    log_var = np.log10(variations)
    slope, intercept = np.polyfit(log_dx, log_var, 1)
    fit_x = np.linspace(log_dx.min(), log_dx.max(), 50)
    return figure([
        panel([
            line(densities, variations, color=STEELBLUE, marker='circle'),
            hline(1.0, color=MUTED, dash='dotted', opacity=0.5, label='1% threshold'),
        ], title='Width oscillation vs. grid density', xlabel=r'Grid points per $\sigma$',
            ylabel=r'$\sigma_x$ variation (%)', yscale='log', grid=True, legend=True),
        panel([
            points(log_dx, log_var, color=STEELBLUE, marker_size=8),
            line(fit_x, slope * fit_x + intercept, color=CORAL, dash='dashed',
                 label=f'slope = {slope:.1f} (expect 2.0)'),
        ], title=r'Convergence rate: $O(\Delta x^2)$', xlabel=r'$\log_{10}(\Delta x)$',
            ylabel=r'$\log_{10}$(variation %)', grid=True, legend=True),
    ], size=(10, 4), rows=1, cols=2)


@builder('01', 'Harmonic oscillator dynamics — expectation values', '01_expectation_grid')
def expectation_grid(ns):
    t, sigma, E = ns['t_eval'], ns['sigma'], ns['E_analytical']
    classical = dict(color=NEUTRAL, width=0.8, dash='dashed', opacity=0.5)
    return figure([
        panel([line(t, ns['x_expect'], color=STEELBLUE), line(t, ns['x_classical'], **classical), zero()],
              title='Position', ylabel=r'$\langle x \rangle$', grid=True),
        panel([line(t, ns['p_expect'], color=CORAL), line(t, ns['p_classical'], **classical), zero()],
              title='Momentum', ylabel=r'$\langle p \rangle$', grid=True),
        panel([line(t, ns['sigma_x'], color=SEAGREEN), hline(sigma, label=r'$\sigma_0$', **classical)],
              title='Wave packet width', xlabel='Time', ylabel=r'$\sigma_x$', grid=True, legend=SMALL),
        panel([line(t, ns['E_expect'], color=GOLDENROD), hline(E, label='analytical', **classical)],
              title='Total energy', xlabel='Time', ylabel=r'$\langle E \rangle$', ylim=(E * 0.95, E * 1.05),
              grid=True, legend=SMALL),
    ], size=(11, 7), rows=2, cols=2, sharex=True, title='Harmonic oscillator dynamics — expectation values')


@builder('01', r"Real and imaginary parts of $\psi$ during one period", '01_real_imaginary')
def real_imaginary(ns):
    x, L, y = ns['x'], ns['L'], ns['solution'].y
    panels = []
    for i, (idx, label) in enumerate(zip(ns['snapshot_indices'], ns['snapshot_labels'])):
        psi = y[:, idx]
        panels.append(panel([
            band(x, np.abs(psi) ** 2, 0, color=MUTED, opacity=0.15),
            line(x, np.real(psi), color=STEELBLUE, width=1.2, label=r'Re($\psi$)'),
            line(x, np.imag(psi), color=CORAL, width=1.2, label=r'Im($\psi$)'),
            line(x, np.abs(psi), color=NEUTRAL, width=0.5, opacity=0.4, label=r'$|\psi|$'),
            zero(),
        ], title=label, ylabel=r'$\psi(x)$', xlabel='x' if i == 3 else None, xlim=(-L, L), ylim=(-0.8, 0.8),
            grid=True, legend={'position': 'upper left', 'columns': 3, 'size': 'small'} if i == 0 else None))
    return figure(panels, size=(10, 10), sharex=True, title=r'Real and imaginary parts of $\psi$ during one period')


@builder('01', 'Probability current density at four snapshots', '01_current_density')
def current_density(ns):
    x, L, y, j_ylim = ns['x'], ns['L'], ns['solution'].y, ns['j_ylim']
    panels = []
    for i, (idx, label, j) in enumerate(zip(ns['snapshot_indices'], ns['snapshot_labels'], ns['j_snapshots'])):
        pdf = np.abs(y[:, idx]) ** 2
        j_max = np.max(np.abs(j)) * 1.1
        panels.append(panel([
            band(x, pdf / np.max(pdf) * j_ylim, 0, color=MUTED, opacity=0.1, label=r'$|\psi|^2$ (scaled)'),
            line(x, j, color=ORCHID, label='j(x)'),
            zero(),
        # At t = 0 the current vanishes everywhere; leave the range to the renderer then.
        ], title=label, ylabel='j(x)', xlabel='x' if i == 3 else None, xlim=(-L, L),
            ylim=(-j_max, j_max) if j_max > 0 else None,
            grid=True, legend={'position': 'upper left', 'columns': 2, 'size': 'small'} if i == 0 else None))
    return figure(panels, size=(10, 10), sharex=True, title='Probability current density at four snapshots')


@builder('01', 'Husimi Q function at t = 0', '01_husimi_3d')
def husimi(ns):
    return figure([panel([
        surface(ns['XQ'], ns['PQ'], ns['Q_frames'][0], colormap={'role': 'sequential'}, opacity=0.9),
    ], kind='axes3d', title='Husimi Q function at t = 0', x=axis('x (position)'), y=axis('p (momentum)'),
        z=axis('Q(x, p)'), view={'elevation': 30, 'azimuth': -60})], size=(10, 7))


# ── 02 Anharmonic oscillator ──────────────────────────────────────────────────

@builder('02', 'Harmonic vs. anharmonic potential', '02_potentials')
def potentials(ns):
    x, x0, lam = ns['x'], ns['x0_displacement'], ns['lam']
    return figure([panel([
        line(x, ns['V_harm'], color=NEUTRAL, width=1, dash='dashed', opacity=0.6, label='Harmonic'),
        line(x, ns['V_anharm'], color=STEELBLUE, label=f'Anharmonic ($\\lambda = {lam}$)'),
        vline(x0, color=CORAL, dash='dotted', opacity=0.5, label=f'$x_0 = {x0}$'),
        vline(-x0, color=CORAL, dash='dotted', opacity=0.5),
    ], title='Harmonic vs. anharmonic potential', xlabel='x', ylabel='V(x)', ylim=(0, 20),
        grid=True, legend=SMALL)], size=(8, 4))


@builder('02', "ax.set_title('Energy levels')", '02_energy_levels')
def energy_levels(ns):
    E_harm, E_anharm = ns['E_harm'], ns['E_anharm']
    gaps_harm, gaps_anharm = ns['gaps_harm'], ns['gaps_anharm']
    levels = [line([0, 1], [E, E], color=NEUTRAL, opacity=0.6) for E in E_harm]
    levels += [line([2, 3], [E, E], color=STEELBLUE) for E in E_anharm]
    n = np.arange(len(gaps_harm))
    return figure([
        panel(levels, title='Energy levels', ylabel='Energy',
              x=axis(ticks=[0.5, 2.5], tick_labels=['Harmonic', 'Anharmonic']), grid={'axis': 'y'}),
        panel([
            line(n, gaps_harm, color=NEUTRAL, marker='circle', opacity=0.6, label='Harmonic'),
            line(n, gaps_anharm, color=STEELBLUE, marker='circle', label='Anharmonic'),
            hline(1.0, color=NEUTRAL, dash='dashed', width=0.5, opacity=0.3),
        ], title='Energy level spacing', xlabel='Level index n', ylabel='$E_{n+1} - E_n$', grid=True, legend=True),
    ], size=(11, 5), rows=1, cols=2)


@builder('02', 'Position difference (anharmonic - harmonic)', '02_harmonic_vs_anharmonic')
def harmonic_vs_anharmonic(ns):
    t = ns['t_eval'] / ns['T_osc']
    harmonic = dict(color=NEUTRAL, width=1, opacity=0.4, label='Harmonic')
    return figure([
        panel([line(t, ns['x_h'], **harmonic), line(t, ns['x_a'], color=STEELBLUE, label='Anharmonic'), zero()],
              title='Position expectation value', ylabel=r'$\langle x \rangle$', grid=True, legend=True),
        panel([line(t, ns['sig_h'], **harmonic), line(t, ns['sig_a'], color=STEELBLUE, label='Anharmonic'),
               hline(ns['sigma'], color=NEUTRAL, dash='dashed', width=0.8, opacity=0.3,
                     label=f'Initial $\\sigma = {ns["sigma"]:.3f}$')],
              title='Wave packet width', ylabel=r'$\sigma_x$', grid=True, legend=True),
        panel([line(t, ns['x_a'] - ns['x_h'], color=CORAL), zero()],
              title='Position difference (anharmonic - harmonic)', xlabel='Time (oscillation periods)',
              ylabel=r'$\Delta\langle x \rangle$', grid=True),
    ], size=(10, 9), sharex=True)


@builder('02', 'Probability density snapshots: harmonic vs. anharmonic', '02_density_snapshots')
def density_snapshots(ns):
    x, L = ns['x'], ns['L']
    panels = []
    for i, (idx, period) in enumerate(zip(ns['snapshot_indices'], ns['snapshot_periods'])):
        pdf_h, pdf_a = np.abs(ns['sol_h'].y[:, idx]) ** 2, np.abs(ns['sol_a'].y[:, idx]) ** 2
        panels.append(panel([
            band(x, pdf_h, 0, color=MUTED, opacity=0.2, label='Harmonic'),
            line(x, pdf_h, color=NEUTRAL, width=0.8, opacity=0.5),
            band(x, pdf_a, 0, color=STEELBLUE, opacity=0.4, label='Anharmonic'),
            line(x, pdf_a, color=STEELBLUE),
        ], title=f't = {period} periods', ylabel=r'$|\psi|^2$', xlabel='x' if i == 3 else None, xlim=(-L, L),
            grid=True, legend=SMALL if i == 0 else None))
    return figure(panels, size=(10, 10), sharex=True,
                  title='Probability density snapshots: harmonic vs. anharmonic')


@builder('02', 'Autocorrelation: harmonic (returns to 1 every period)', '02_autocorrelation')
def autocorrelation(ns):
    t = ns['t_eval'] / ns['T_osc']
    return figure([
        panel([line(t, ns['autocorr_h'], color=NEUTRAL, width=1, opacity=0.6)],
              title='Autocorrelation: harmonic (returns to 1 every period)', ylabel=r'$|C(t)|^2$',
              ylim=(-0.05, 1.05), grid=True),
        panel([line(t, ns['autocorr_a'], color=STEELBLUE)],
              title='Autocorrelation: anharmonic (decays as wave packet spreads)', xlabel='Time (oscillation periods)',
              ylabel=r'$|C(t)|^2$', ylim=(-0.05, 1.05), grid=True),
    ], size=(10, 6), sharex=True)


@builder('02', 'hunting for revivals', '02_revival_search')
def revival_search(ns):
    T_osc, T_rev = ns['T_osc'], ns['T_rev']
    return figure([panel([
        line(ns['t_long'] / T_osc, ns['autocorr_long'], color=STEELBLUE, width=1),
        vline(T_rev / T_osc, color=CORAL, dash='dashed', opacity=0.7,
              label=f'Predicted revival ({T_rev / T_osc:.1f} periods)'),
    ], title='Autocorrelation over long time — hunting for revivals', xlabel='Time (oscillation periods)',
        ylabel=r'$|C(t)|^2$', ylim=(-0.05, 1.05), grid=True, legend=True)], size=(12, 4))


@builder('02', 'Wave packet at special times during long evolution', '02_special_times')
def special_times(ns):
    x, L, dx, t_long, psi_0, y = ns['x'], ns['L'], ns['dx'], ns['t_long'], ns['psi_0'], ns['sol_long'].y
    panels = []
    for i, (label, t_target) in enumerate(ns['times_of_interest'].items()):
        idx = np.argmin(np.abs(t_long - t_target))
        pdf = np.abs(y[:, idx]) ** 2
        overlap = np.abs(np.sum(np.conj(psi_0) * y[:, idx]) * dx) ** 2
        panels.append(panel([
            band(x, pdf, 0, color=STEELBLUE, opacity=0.4),
            line(x, pdf, color=STEELBLUE),
            line(x, np.abs(psi_0) ** 2, color=NEUTRAL, width=0.8, dash='dashed', opacity=0.3, label='Initial'),
        ], title=f'{label}  ($|C|^2 = {overlap:.3f}$)', ylabel=r'$|\psi|^2$', xlabel='x' if i == 3 else None,
            xlim=(-L, L), grid=True, legend={'position': 'upper left', 'size': 'small'} if i == 0 else None))
    return figure(panels, size=(10, 10), sharex=True, title='Wave packet at special times during long evolution')


@builder('02', 'long-time dynamics', '02_long_time')
def long_time(ns):
    T_osc, T_rev, sigma, lam = ns['T_osc'], ns['T_rev'], ns['sigma'], ns['lam']
    t = ns['t_long'] / T_osc
    E_long = ns['E_long']
    revival = dict(color=CORAL, dash='dashed', width=0.8, opacity=0.5)
    return figure([
        panel([line(t, ns['x_long'], color=STEELBLUE, width=0.8), vline(T_rev / T_osc, **revival), zero()],
              title='Position', ylabel=r'$\langle x \rangle$', grid=True),
        panel([line(t, ns['sig_long'], color=STEELBLUE, width=0.8),
               hline(sigma, color=NEUTRAL, dash='dashed', width=0.8, opacity=0.3), vline(T_rev / T_osc, **revival)],
              title='Wave packet width', ylabel=r'$\sigma_x$', grid=True),
        panel([line(t, (E_long - E_long[0]) / E_long[0], color=GOLDENROD, width=0.8),
               vline(T_rev / T_osc, **revival), zero()],
              title='Energy conservation (relative drift)', ylabel=r'$(\langle E \rangle - E_0) / E_0$', grid=True),
        panel([line(t, ns['autocorr_long'], color=STEELBLUE, width=0.8),
               vline(T_rev / T_osc, label=f'$T_{{rev}} \\approx {T_rev / T_osc:.0f}$ periods', **revival)],
              title='Autocorrelation', xlabel='Time (oscillation periods)', ylabel=r'$|C(t)|^2$',
              ylim=(-0.05, 1.05), grid=True, legend=True),
    ], size=(12, 12), sharex=True, title=f'Anharmonic oscillator ($\\lambda = {lam}$) — long-time dynamics')


# ── 03 Determining eigenstates ────────────────────────────────────────────────

@builder('03', 'Shooting with E = ', '03_shooting')
def shooting(ns):
    x, V, E_try, phi = ns['x_eval'], ns['V'], ns['E_try'], ns['phi']
    return figure([
        panel([
            line(x, V(x), color=NEUTRAL, label='V(x)'),
            hline(E_try, color=CORAL, dash='dashed', label=f'E = {E_try}'),
        ], title=f'Shooting with E = {E_try} (not an eigenvalue)', ylabel='Energy', ylim=(0, 10),
            grid=True, legend=True),
        panel([
            line(x, phi, color=STEELBLUE),
            hline(0, color=NEUTRAL, width=0.3),
            band(x, -5, 5, where=V(x) > E_try, color=literal('red'), opacity=0.06, label='Classically forbidden'),
        ], xlabel='x', ylabel=r'$\phi(x)$', ylim=(-5, 5), grid=True, legend=True),
    ], size=(9, 7), sharex=True, height_ratios=(1, 2))


@builder('03', 'as a function of energy', '03_energy_scan')
def energy_scan(ns):
    x_probe = ns['x_probe']
    return figure([panel([
        line(ns['E_scan'], ns['phi_signed_log'], color=STEELBLUE, width=1),
        hline(0, color=NEUTRAL, width=0.5),
    ], title=f'Solution at x = {x_probe} as a function of energy', xlabel='Energy E',
        ylabel=r'sign($\phi$) $\times$ log$_{10}$(1 + |$\phi$|)  at  x = ' + f'{x_probe}', grid=True)],
        size=(10, 5))


@builder('03', 'eigenstates of the anharmonic oscillator', '03_eigenstates')
def eigenstates(ns):
    x, V, E_n, states, n_show, lam = (ns[k] for k in ('x_wf_span', 'V', 'E_n', 'eigenstates', 'n_show', 'lam'))
    colors = [STEELBLUE, CORAL, SEAGREEN, GOLDENROD]
    return figure([
        panel([line(x, V(x), color=NEUTRAL, label='V(x)')]
              + [hline(E_n[n], color=colors[n], dash='dashed', label=f'$E_{n}$ = {E_n[n]:.4f}') for n in range(n_show)],
              title=f'First {n_show} eigenstates of the anharmonic oscillator ($\\lambda$ = {lam})',
              ylabel='Energy', ylim=(0, 10), grid=True, legend=SMALL),
        panel([line(x, states[n], color=colors[n], label=f'$\\phi_{n}(x)$') for n in range(n_show)]
              + [hline(0, color=NEUTRAL, width=0.3)],
              xlabel='x', ylabel=r'$\phi_n(x)$', xlim=(ns['x_start'], ns['x_end']), ylim=(-1, 1),
              grid=True, legend=SMALL),
    ], size=(9, 7), sharex=True, height_ratios=(1, 2))


@builder('03', "label='Overlap (log scale)'", '03_overlap')
def overlap(ns):
    M = ns['M']
    return figure([panel([
        heatmap(np.abs(ns['overlap']), scale='log', limits=(1e-6, 1), colorbar={'label': 'Overlap (log scale)'}),
    ], title=r'$|\langle \phi_m | \phi_n \rangle|$', x=axis('n', ticks=range(M)), y=axis('m', ticks=range(M)))],
        size=(6, 5))


def expansion(ns, target, coefficients, target_label, title, middle_title, bottom):
    x, states, M = ns['x_trunc'], ns['eigenstates_trunc'], ns['M']
    reconstructions = [line(x, sum(coefficients[n] * states[n] for n in range(k)), width=1.2, opacity=0.8,
                            label=f'{k} eigenstates') for k in (1, 3, 5, 10)]
    return figure([
        panel([line(x, target, color=NEUTRAL, width=2, label=target_label), *reconstructions],
              title=title, xlabel='x', ylabel=r'$f(x)$', grid=True, legend=SMALL),
        panel([line(x, coefficients[n] * states[n], color=palette(n), width=1.2, label=f'$c_{n} \\phi_{n}$')
               for n in range(M)]
              + [line(x, target, color=NEUTRAL, dash='dashed', opacity=0.4, label='Target'),
                 hline(0, color=NEUTRAL, width=0.3)],
              title=middle_title, xlabel='x', ylabel=r'$c_n \phi_n(x)$', grid=True,
              legend={'position': 'upper left', 'columns': 4, 'size': 'small'}),
        bottom,
    ], size=(10, 12))


@builder('03', 'Eigenstate expansion of a displaced Gaussian', '03_expansion_gaussian')
def expansion_gaussian(ns):
    M = ns['M']
    bottom = panel([line(range(1, M + 1), ns['residuals'], color=CORAL, marker='circle', label=r'$\|f - f_M\|^2$')],
                   title='Convergence of the expansion', y=axis('Residual norm squared', scale='log'),
                   x=axis('Number of eigenstates $M$', ticks=range(1, M + 1)), grid=True, legend=True)
    return expansion(ns, ns['f_test'][ns['mask']], ns['c_n'], 'Target $f(x)$',
                     'Eigenstate expansion of a displaced Gaussian',
                     'Individual eigenstate contributions (sum = reconstruction)', bottom)


@builder('03', 'Expanding an antisymmetric function with a sharp jump', '03_expansion_antisymmetric')
def expansion_antisymmetric(ns):
    M, c = ns['M'], ns['c_n_odd']
    bottom = panel([bars(range(M), c ** 2, colors=[STEELBLUE if n % 2 == 0 else palette(3) for n in range(M)])],
                   title=r'Expansion coefficients: even $n$ (blue) vanish, odd $n$ (red) survive',
                   x=axis('Eigenstate index $n$', ticks=range(M)), ylabel=r'$|c_n|^2$', grid={'axis': 'y'})
    return expansion(ns, ns['f_odd'][ns['mask']], c, r'Target $f(x) = \mathrm{sign}(x) e^{-x^2/8}$',
                     'Expanding an antisymmetric function with a sharp jump',
                     'Only odd eigenstates contribute (even ones vanish by symmetry)', bottom)
