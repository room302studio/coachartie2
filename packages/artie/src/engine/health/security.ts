/**
 * Security Monitor - incident stats behind the /security routes.
 *
 * Nothing records incidents (that was never wired), so the stats are always empty.
 */

interface SecurityIncident {
  timestamp: Date;
  userId: string;
  messageId: string;
  incidentType:
    | 'structured_output_leak'
    | 'debug_info_leak'
    | 'system_prompt_leak'
    | 'internal_reasoning_leak';
  patterns: string[];
  originalLength: number;
  sanitizedLength: number;
  reductionPercent: number;
  severity: 'low' | 'medium' | 'high' | 'critical';
}

class SecurityMonitor {
  private incidents: SecurityIncident[] = [];
  private patternCounts = new Map<string, number>();

  /**
   * Get security statistics for monitoring
   */
  getSecurityStats(): {
    totalIncidents: number;
    incidentsByType: Record<string, number>;
    incidentsBySeverity: Record<string, number>;
    topPatterns: Array<{ pattern: string; count: number }>;
    recentIncidents: SecurityIncident[];
  } {
    const incidentsByType: Record<string, number> = {};
    const incidentsBySeverity: Record<string, number> = {};

    this.incidents.forEach((incident) => {
      incidentsByType[incident.incidentType] = (incidentsByType[incident.incidentType] || 0) + 1;
      incidentsBySeverity[incident.severity] = (incidentsBySeverity[incident.severity] || 0) + 1;
    });

    const topPatterns = Array.from(this.patternCounts.entries())
      .sort(([, a], [, b]) => b - a)
      .slice(0, 10)
      .map(([pattern, count]) => ({ pattern, count }));

    return {
      totalIncidents: this.incidents.length,
      incidentsByType,
      incidentsBySeverity,
      topPatterns,
      recentIncidents: this.incidents.slice(-10),
    };
  }

  /**
   * Check if we're seeing concerning security trends
   */
  checkSecurityTrends(): {
    criticalIncidents: number;
    highIncidentsRecent: number;
    patternTrendAlert: boolean;
    recommendations: string[];
  } {
    const last24Hours = Date.now() - 24 * 60 * 60 * 1000;
    const recentIncidents = this.incidents.filter((i) => i.timestamp.getTime() > last24Hours);

    const criticalIncidents = recentIncidents.filter((i) => i.severity === 'critical').length;
    const highIncidentsRecent = recentIncidents.filter((i) => i.severity === 'high').length;

    // Check for pattern trend alerts (same pattern appearing frequently)
    const recentPatternCounts = new Map<string, number>();
    recentIncidents.forEach((incident) => {
      incident.patterns.forEach((pattern) => {
        recentPatternCounts.set(pattern, (recentPatternCounts.get(pattern) || 0) + 1);
      });
    });

    const patternTrendAlert = Array.from(recentPatternCounts.values()).some((count) => count > 5);

    const recommendations: string[] = [];

    if (criticalIncidents > 0) {
      recommendations.push(
        'URGENT: Review model configuration - critical information leaks detected'
      );
    }
    if (highIncidentsRecent > 10) {
      recommendations.push(
        'Consider stricter model prompting to reduce internal reasoning exposure'
      );
    }
    if (patternTrendAlert) {
      recommendations.push('Review sanitization patterns - new attack vectors may be emerging');
    }

    return {
      criticalIncidents,
      highIncidentsRecent,
      patternTrendAlert,
      recommendations,
    };
  }
}

// Export singleton
export const securityMonitor = new SecurityMonitor();
